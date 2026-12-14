using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Инвариант: СОСТАВ инструментов MCP-серверов не зависит от хода.
///
/// Набор ключей серверов и отпечаток состава их инструментов входят в сигнатуру запуска CLI
/// (BuildLaunchSignature). Как только состав начинает зависеть от свойств хода — глубины
/// делегирования, текста, флага подавления — сигнатура «мерцает» между ходами, и каждый такой
/// переход убивает процесс claude вместе со ВСЕМИ MCP-серверами: незавершённые вызовы падают
/// «Stream closed», а инструменты то появляются, то исчезают («No such tool available»).
///
/// На эти грабли наступали трижды: WORKSPACE_WRITE по интенту хода, PERSONAS_WRITE/MENTIONS по
/// тексту, TASKS_EXECUTE и срезание секций chats/destructive по agentDepth. Все ограничения
/// теперь проверяет бэкенд по актуальному состоянию сессии (DenyOnDelegatedTurnAttribute),
/// а состав остаётся постоянным.
///
/// Тест сторожевой: читает исходник BuildTurnMcpConfig и следит, чтобы в нём не появилось
/// обращений к состоянию хода. Подсказки в системном промпте под запрет не попадают — они
/// в сигнатуру не входят и меняться от хода к ходу могут.
/// </summary>
[Trait("Category", "Invariant")]
public class McpToolsetStabilityTests
{
    // ClaudeSession.cs переехал при выносе вертикали Llm (мерж e9bd6f74):
    // backend/ClaudeHomeServer/Services/Llm/Claude/ → backend/ClaudeHomeServer.Llm/Claude/
    // Ищем по обоим путям: новому (текущее) и старому (на случай отката).
    private static string? FindSource()
    {
        return FindSourceIn("ClaudeHomeServer.Llm", "Claude", "ClaudeSession.cs")
            ?? FindSource("Services", "Llm", "Claude", "ClaudeSession.cs");
    }

    private static string? FindSourceIn(string assembly, params string[] relative)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine([dir.FullName, "backend", assembly, .. relative]);
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        return null;
    }

    private static string? FindSource(params string[] relative)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine([dir.FullName, "backend", "ClaudeHomeServer", .. relative]);
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        return null;
    }

    // Тело метода по его сигнатуре (до начала следующего объявления): фасад это или роль из
    // Services/Sessions — не важно, сигнатуры читаем в тех файлах, где живёт решение.
    // internal с волны 2 http входит в допустимые «следующие» — PersonasEnabled/
    // ConsultantsEnabled открыты тулсетам, и за ними могут идти internal-соседи
    private static string MethodBody(string source, string signature)
    {
        // Переводы строк нормализуем с обеих сторон: исходник на Windows-чекауте идёт с CRLF,
        // на Linux (CI и прод-хост) — с LF, и сигнатура, записанная под одну платформу,
        // на другой молча не находилась бы.
        source = source.Replace("\r\n", "\n");
        signature = signature.Replace("\r\n", "\n");
        var start = source.IndexOf(signature, StringComparison.Ordinal);
        start.Should().BeGreaterThan(0, $"метод «{signature}» обязан существовать");
        var end = source.IndexOf("\n    private ", start + signature.Length, StringComparison.Ordinal);
        if (end < 0) end = source.IndexOf("\n    public ", start + signature.Length, StringComparison.Ordinal);
        if (end < 0) end = source.IndexOf("\n    internal ", start + signature.Length, StringComparison.Ordinal);
        // Роль из Services/Sessions компактна, и проверяемый метод может быть последним в
        // классе: тогда его конец — закрывающая скобка класса (она одна идёт в нулевой колонке).
        if (end < 0) end = source.IndexOf("\n}", start + signature.Length, StringComparison.Ordinal);
        end.Should().BeGreaterThan(start, "за методом обязано идти следующее объявление или конец класса");
        return string.Join('\n', source[start..end].Split('\n')
            .Where(l => !l.TrimStart().StartsWith("//", StringComparison.Ordinal)));
    }

    // Единая точка сборки LlmSessionContext (S3-5). До выноса процесса CLI их было три в
    // SessionManager — StartNewSessionAsync и обе ветки EnsureProcessCoreAsync, и проверки ниже
    // ловили забытую ветку «вне проекта» по телам этих методов. После S3-5 конструкция одна
    // (TurnLaunchContextFactory.Compose), поэтому проверка та же по смыслу, но другая по форме:
    // что точка в Services/ ровно одна (инвариант шага закреплён в коде, а не только в разборе
    // диффа) и что в ней — каждый проверяемый сервер. Забытый сервер дал бы личному чату другой
    // состав инструментов на первом ходу и после перезапуска процесса — «No such tool available».
    private static string ContextConstructionPoint()
    {
        var path = FindSource("Services", "Sessions", "TurnLaunchContextFactory.cs");
        Skip.If(path is null, "TurnLaunchContextFactory.cs не найден (сборка вне дерева репозитория)");

        var servicesDir = Path.GetDirectoryName(Path.GetDirectoryName(path!))!;
        Directory.EnumerateFiles(servicesDir, "*.cs", SearchOption.AllDirectories)
            .Sum(f => Regex.Matches(File.ReadAllText(f), @"new LlmSessionContext\(").Count)
            .Should().Be(1, "после S3-5 конструкция LlmSessionContext в Services/ одна — "
                + "TurnLaunchContextFactory.Compose; любая новая точка обязана пройти те же проверки ниже");

        return MethodBody(File.ReadAllText(path!), "private LlmSessionContext Compose(");
    }

    [Fact]
    public void СоставИнструментовХода_НеЗависитОтСостоянияХода()
    {
        var path = FindSource();
        path.Should().NotBeNull(
            "ClaudeSession.cs не найден ни по одному из ожидаемых путей: "
            + "backend/ClaudeHomeServer.Llm/Claude/ (новый) или "
            + "backend/ClaudeHomeServer/Services/Llm/Claude/ (старый)");

        var source = File.ReadAllText(path!);
        // Сигнатуру ищем регулярным выражением, а не точной строкой: кортеж возврата растёт
        // (Path, ServerKeys, потом ServerNames…), и на каждом расширении сторож падал «метод
        // не найден» — то есть сообщал не о нарушении инварианта, а о собственной хрупкости.
        var signature = Regex.Match(source, @"private \([^)]*\) BuildTurnMcpConfig\(");
        signature.Success.Should().BeTrue("метод сборки MCP-конфига хода обязан существовать");
        var start = signature.Index;

        // Конец метода — начало следующего (MapMcpPath идёт сразу за ним)
        var end = source.IndexOf("private string? MapMcpPath", start, StringComparison.Ordinal);
        end.Should().BeGreaterThan(start, "за BuildTurnMcpConfig обязан идти MapMcpPath");

        var body = source[start..end];

        // Комментарии из проверки убираем: они объясняют ИСТОРИЮ гейтов и упоминают их имена
        var code = string.Join('\n', body.Split('\n')
            .Where(l => !l.TrimStart().StartsWith("//", StringComparison.Ordinal)));

        code.Should().NotContain("_currentTurnAgentDepth",
            "глубина делегирования не должна влиять на состав инструментов — гейт живёт на бэкенде "
            + "(DenyOnDelegatedTurnAttribute), иначе процесс CLI перезапускается между ходами");
        code.Should().NotContain("_currentTurnSuppressTasksExecute",
            "подавление запуска исполнителя проверяет бэкенд, а не состав инструментов");
        code.Should().NotContain("turnText",
            "текст хода не должен влиять на состав инструментов (грабли WriteIntentGate)");
    }

    /// <summary>
    /// И7 (B1b): specialty у personas_create/update — string БЕЗ enum. Записи реестра
    /// специальностей-данных меняются в рантайме, а схема входит в сигнатуру запуска CLI:
    /// динамический enum перезапускал бы процесс со всеми MCP-серверами на каждую правку
    /// реестра. Ключи инстанса модель узнаёт из описания (GET /api/specialties), разбор —
    /// на бэкенде единым SpecialtyRefParser, неизвестный — отказ со списком.
    /// </summary>
    [Fact]
    public void Персоны_Специальность_ВСхемеСтрокойБезEnum()
    {
        var tools = ClaudeHomeServer.Services.Mcp.Http.PersonasToolset.ManageHeadTools(true)
            .Where(t => t.Name is "personas_create" or "personas_update")
            .ToList();

        tools.Should().HaveCount(2, "create и update — единственные носители параметра specialty");
        foreach (var tool in tools)
        {
            var specialty = tool.InputSchema["properties"]!["specialty"]!.AsObject();
            specialty["type"]!.GetValue<string>().Should().Be("string");
            specialty.ContainsKey("enum").Should().BeFalse(
                "enum разъехался бы с реестром и зависел бы от данных, а не от кода");
            specialty["description"]!.GetValue<string>()
                .Should().Contain("GET /api/specialties", "ключи инстанса модель берёт из описания")
                .And.Contain("reviewer", "встроенные ключи перечислены");
        }
    }

    /// <summary>
    /// Per-persona рубильники серверов (ключи personas/consultants/codegraph/notifications/
    /// widgets): гейт обязан жить в одной точке роли контекста запуска (S3-4) и решаться
    /// ТОЛЬКО по персоне — иначе состав tools/list начнёт зависеть от хода со всеми
    /// последствиями выше. Обёртки на фасаде не проверяются: они ничего не решают.
    /// </summary>
    [SkippableTheory]
    [InlineData("BuiltinMcpContexts.cs", "internal WidgetsMcpContext? BuildWidgetsContext", "widgets")]
    [InlineData("BuiltinMcpContexts.cs", "internal CodeGraphMcpContext? BuildCodeGraphContext", "codegraph")]
    [InlineData("BuiltinMcpContexts.cs", "internal ArchitectureMcpContext? BuildArchitectureContext", "architecture")]
    // internal с волны 2 http: те же формулы резолвят тулсеты по живой сессии-вызывателю
    [InlineData("PersonaLayerBuilder.cs", "internal bool PersonasEnabled", "personas")]
    [InlineData("PersonaLayerBuilder.cs", "internal bool ConsultantsEnabled", "consultants")]
    // Серверы личного реестра владельца: ключ каталога — «mcp:<ключ сервера>»,
    // выключает только Off-привязка персоны. Состав от хода не зависит.
    [InlineData("ExternalMcpContexts.cs", "internal Func<ExternalMcpContext?>? BuildExternalMcpProvider", "mcp:")]
    public void РубильникиСерверов_ГейтятсяТолькоПоПерсоне(string file, string signature, string key)
    {
        var path = FindSource("Services", "Sessions", file);
        Skip.If(path is null, $"{file} не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!), signature);

        body.Should().Contain($"\"{key}\"",
            $"сервер обязан гейтиться Tool-ключом {key} (Off-привязка type: tool, target: {key})");
        body.Should().MatchRegex(@"(ServerToolEnabled|McpServerGranted|ConsultantsEnabled|NotificationsEnabled)\(",
            "решение принимает единая точка PersonaBindingsService.ServerToolEnabled "
            + "(для консультантов и персон — обёртки ConsultantsEnabled/PersonasEnabled "
            + "с исключением для групповых чатов; для уведомлений — NotificationsEnabled "
            + "с дефолтом по роли; для серверов реестра в allow-модели — McpServerGranted)");
        body.Should().NotContain("_currentTurn",
            "состояние хода не должно влиять на состав серверов");
    }

    /// <summary>
    /// Каскад доступности серверов личного реестра в теле BuildExternalMcpProvider —
    /// allow-модель (единственная): реестр → Project.McpServersOn → выдача персоне
    /// McpServerGranted, чистое условие McpDelivery. Все оси — свойства owner/project/persona,
    /// ни одна не смотрит на ход; выпадение любой означало бы, что настройка молча перестала
    /// действовать.
    /// </summary>
    [SkippableFact]
    public void КаскадРеестра_AllowОсиНаМесте()
    {
        var path = FindSource("Services", "Sessions", "ExternalMcpContexts.cs");
        Skip.If(path is null, "ExternalMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal Func<ExternalMcpContext?>? BuildExternalMcpProvider");

        // Общая ось 0 — рубильник самой записи реестра
        body.Should().Contain("record.Enabled", "первая ось каскада — рубильник самой записи реестра");
        // deny-модель умерла вместе с флагом mcp-allowlist
        body.Should().NotContain("McpServersOff", "deny-модель McpServersOff зачищена");
        body.Should().NotContain("ServerToolEnabled(", "deny-ветка Off-привязки зачищена");
        // Оси allow-модели
        body.Should().Contain("McpServersOn",
            "allow-модель: сервер включается в проекте через McpServersOn");
        body.Should().Contain("McpServerGranted(", "allow-модель: выдача сервера персоне");
        body.Should().Contain("ShouldDeliver",
            "allow-модель: чистое условие доставки вынесено в McpDelivery.ShouldDeliver");
        // Свойства хода в условие не входят — состав tools/list стабилен
        body.Should().NotContain("_currentTurn",
            "состояние хода не должно влиять на состав серверов реестра");
    }

    /// <summary>
    /// Чистое условие allow-доставки (McpDelivery.ShouldDeliver) обязано сверять все входы
    /// правила: рубильник записи (Enabled), ось «вне проектов» (AllowOutsideProjects) и
    /// AND-гейт профиля «Только чтение» (AllowReadOnlyPersonas). Выпадение любого — тихая
    /// потеря настройки; все входы — свойства owner/project/persona/записи, не хода.
    /// </summary>
    [SkippableFact]
    public void AllowМодель_ЧистоеУсловиеДоставки_СодержитВсеоси()
    {
        var path = FindSource("Services", "Mcp", "McpDelivery.cs");
        Skip.If(path is null, "McpDelivery.cs не найден (сборка вне дерева репозитория)");

        var source = File.ReadAllText(path!);
        var start = source.IndexOf("public static bool ShouldDeliver(", StringComparison.Ordinal);
        start.Should().BeGreaterThan(0, "метод ShouldDeliver обязан существовать");
        // Тело метода — от сигнатуры до конца файла (в McpDelivery.cs единственный метод);
        // XML-doc перед сигнатурой сюда не попадает, а внутренние //-комментарии выкидываем,
        // чтобы ассенты судили по коду, а не по пояснениям.
        var body = string.Join('\n', source[start..].Split('\n')
            .Where(l => !l.TrimStart().StartsWith("//", StringComparison.Ordinal)));

        body.Should().Contain("record.Enabled", "ось 0 — рубильник записи реестра");
        body.Should().Contain("AllowOutsideProjects",
            "ось «чаты вне проектов»: без неё внепроектный чат теряет сервер");
        body.Should().Contain("AllowReadOnlyPersonas",
            "AND-гейт профиля «Только чтение» — не поглощается allow-list");
        body.Should().Contain("personaGranted", "выдача персоне — вторая половина OR-правила");
        body.Should().Contain("readOnly", "профиль персоны передаётся в условие явно");
    }

    /// <summary>
    /// Статус MCP-серверов пишется из ОДНОЙ точки — обработчика шины для фазы Tools
    /// (приёмник system/init хода). После переезда на шину событий хода роль приёмника
    /// выполняет SafePromptSnapshotAttach, вызываемый подписчиком PromptSnapshotPhase.Tools.
    /// Заводить ради статуса второй канал (правку ClaudeSession, новое поле протокола,
    /// фоновый поллинг) не нужно: init перечисляет все поднятые серверы.
    /// </summary>
    [SkippableFact]
    public void СтатусСерверов_ПишетсяИзПриёмникаSystemInit()
    {
        var path = FindSource("Services", "Sessions", "TurnPassports.cs");
        Skip.If(path is null, "TurnPassports.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "private void SafePromptSnapshotAttach(string sessionId, string snapshotId,\r\n        IReadOnlyList<string> tools, IReadOnlyList<McpServerInfo> servers)");

        body.Should().Contain("RecordFromInit(",
            "наблюдение из system/init обязано попадать в McpStatusStore");
        body.Should().Contain("ResolveOwnerId(",
            "статусы per-owner: владельца сессии резолвит единая точка SessionManager.ResolveOwnerId");
    }

    /// <summary>
    /// Профиль «Только чтение» режет серверы реестра ЦЕЛИКОМ (кроме записей с явным
    /// AllowReadOnlyPersonas — это условие живёт в McpDelivery.ShouldDeliver и проверяется
    /// тестом AllowМодель_ЧистоеУсловиеДоставки_СодержитВсеоси), а не запретами на отдельные
    /// инструменты: имена инструментов чужого сервера мы не знаем, они меняются на его стороне,
    /// а неизвестное имя в deny-правиле роняет запуск CLI (история MultiEdit в PersonaAccessPolicy).
    /// </summary>
    [SkippableFact]
    public void ПрофильReadOnly_РежетСерверЦеликом_АНеЕгоИнструменты()
    {
        var path = FindSource("Services", "Sessions", "ExternalMcpContexts.cs");
        Skip.If(path is null, "ExternalMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal Func<ExternalMcpContext?>? BuildExternalMcpProvider");

        body.Should().Contain("PersonaAccess.ReadOnly",
            "профиль персоны доезжает до резолвера доставки (McpDelivery режет RO-персону)");

        // Список запретов профиля не смеет обрастать именами чужих инструментов
        var policy = FindSource("Services", "PersonaAccessPolicy.cs");
        Skip.If(policy is null, "PersonaAccessPolicy.cs не найден");
        File.ReadAllText(policy!).Should().NotContain("mcp__mcp_",
            "инструменты серверов реестра гасятся отключением сервера, а не deny-правилами");
    }

    /// <summary>
    /// Записи встроенных интеграций (IntegrationKeys, сейчас — dify/fal-ai/glif/higgsfield)
    /// доставляются собственной веткой (TryAddHiggsfieldBuiltin и аналоги), а НЕ реестровым
    /// циклом BuildExternalMcpProvider. Иначе у доставки становится две точки истины:
    /// higgsfield лежит в реестре и включён в проекте/персоне — и доедет реестровым путём
    /// мимо продуктовой формулы (рубильник Enabled + RO-гейт), да ещё дублем.
    /// </summary>
    [SkippableFact]
    public void Хиггсфилд_РеестровыйЦикл_ИсключаетВстроенныеИнтеграции()
    {
        var path = FindSource("Services", "Sessions", "ExternalMcpContexts.cs");
        Skip.If(path is null, "ExternalMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal Func<ExternalMcpContext?>? BuildExternalMcpProvider");

        // Тело реестрового цикла обязано знать, что ключи из IntegrationKeys пропускаются —
        // иначе путь «включено в проекте/персоне» доставляет higgsfield мимо продуктовой формулы.
        body.Should().Contain("IntegrationKeys",
            "реестровый цикл BuildExternalMcpProvider обязан пропускать записи встроенных "
            + "интеграций — их доставляет TryAddHiggsfieldBuiltin по рубильнику Enabled и RO-гейту, "
            + "а каскад «проект/персона» к ним не применяется");

        // Гейт ОБЯЗАН сравнивать ключ без учёта регистра: McpRegistry грузит data/mcp-servers.json
        // через JsonFileStore.Load как есть, минуя нормализацию Create/CreateBuiltIn/Update,
        // и запись вроде «HIGGSFIELD» проскользнёт в реестр (ручная правка файла, восстановление
        // из бэкапа, миграция). Array.IndexOf сравнивает по Ordinal — запись поедет реестровым
        // путём мимо продуктовой формулы, и мы получим ровно ту поломку, которую чинили волной 2.
        body.Should().Contain("IntegrationKeys.Contains(",
            "гейт должен использовать Contains, а не Array.IndexOf — последний case-sensitive "
            + "и не ловит ключ, попавший в реестр мимо нормализации");
        body.Should().Contain("StringComparer.OrdinalIgnoreCase",
            "CompareMode OrdinalIgnoreCase — единственное правило, общее с McpRegistry.BuiltinGroupOf, "
            + "иначе классификатор экрана «MCP-серверы» и гейт реестрового цикла разойдутся");
        body.Should().NotContain("Array.IndexOf(Mcp.McpRegistry.IntegrationKeys",
            "Array.IndexOf по Ordinal — возврат к поломке волны 2 через чёрный ход JsonFileStore.Load");
    }

    /// <summary>
    /// Секции-надстройки с пресетом по роли (git/kb в workspace, manage/automation в сервере
    /// персон): решаются ТОЛЬКО по персоне через единую точку SectionEnabled. Свой набор
    /// инструментов у каждой, поэтому зависимость от хода тут так же смертельна.
    /// </summary>
    [SkippableTheory]
    // Волна 3 (ADR-012): формула секций вынесена в BuildWorkspacePlan — ЕДИНУЮ точку
    // состава для конфига хода и живого tools/list тулсета wsp. Сторож смотрит на неё,
    // а не на обёртку BuildWorkspaceContext: иначе он бы молча проверял пустое место
    [InlineData("ExternalMcpContexts.cs", "internal WorkspaceMcpPlan? BuildWorkspacePlan", "git", "kb")]
    [InlineData("PersonaLayerBuilder.cs", "internal PersonasMcpContext? BuildPersonasContext", "personas-manage", "personas-automation")]
    public void СекцииПоРоли_ГейтятсяТолькоПоПерсоне(string file, string signature, string first, string second)
    {
        var path = FindSource("Services", "Sessions", file);
        Skip.If(path is null, $"{file} не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!), signature);

        foreach (var key in new[] { first, second })
            body.Should().Contain($"\"{key}\"",
                $"секция обязана гейтиться Tool-ключом {key} (привязка type: tool, target: {key})");
        body.Should().Contain("SectionEnabled(",
            "решение принимает единая точка PersonaBindingsService.SectionEnabled "
            + "(привязка → Persona.Tools → пресет по specialty)");
        body.Should().NotContain("_currentTurn",
            "состояние хода не должно влиять на состав секций");
    }

    /// <summary>
    /// Сервер уведомлений: дефолт сузили до персон с модулем автоматизации, решение —
    /// единая точка NotificationsEnabled (ключ notifications живёт внутри неё). Обычный
    /// чат получает сервер как раньше. Зависимость от хода тут так же смертельна.
    /// </summary>
    [SkippableFact]
    public void СерверУведомлений_РешаетсяЕдинойТочкойПоПерсоне()
    {
        var path = FindSource("Services", "Sessions", "ExternalMcpContexts.cs");
        Skip.If(path is null, "ExternalMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal NotificationsMcpContext? BuildNotificationsContext");

        body.Should().Contain("NotificationsEnabled(",
            "решение принимает PersonaBindingsService.NotificationsEnabled "
            + "(Off-привязка → Persona.Tools → модуль автоматизации по роли)");
        body.Should().NotContain("_currentTurn",
            "состояние хода не должно влиять на состав серверов");
    }

    /// <summary>
    /// Модуль заметок «комментарии к документам + редкие операции» (ключ notes-annotations,
    /// env NOTES_ANNOTATIONS): состав tools/list сервера заметок зависит от него, значит
    /// решать его смеет только персона.
    /// </summary>
    [SkippableFact]
    public void МодульЗаметок_ГейтитсяТолькоПоПерсоне()
    {
        var path = FindSource("Services", "Sessions", "BuiltinMcpContexts.cs");
        Skip.If(path is null, "BuiltinMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal NotesMcpContext? BuildNotesContext");

        body.Should().Contain("\"notes-annotations\"",
            "модуль обязан гейтиться Tool-ключом notes-annotations");
        body.Should().Contain("SectionEnabled(",
            "решение принимает единая точка PersonaBindingsService.SectionEnabled");
        body.Should().NotContain("_currentTurn",
            "состояние хода не должно влиять на состав инструментов заметок");
    }

    /// <summary>
    /// Сервер редактора картинок (ADR-019 §4) едет в ход по свойствам сессии, владельца и
    /// процесса: чат проекта, флаг image-editor, тулсет в реестре. Признак хода («идёт
    /// генерация», глубина делегирования), фокус и нити картинок перезапускали бы CLI со всеми
    /// серверами.
    /// </summary>
    [SkippableFact]
    public void СерверРедактораКартинок_ГейтитсяПоСессииФлагуИРеестру()
    {
        var path = FindSource("Services", "Sessions", "BuiltinMcpContexts.cs");
        Skip.If(path is null, "BuiltinMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal ImageEditorMcpContext? BuildImageEditorContext");

        body.Should().NotContain("ProjectId", "сервер есть в любом чате владельца — проектном и личном");
        body.Should().NotContain("ImageChat", "отдельного чата картинки в v3 нет");
        body.Should().NotContain("Thread", "фокус и нити картинок не влияют на состав серверов");
        body.Should().Contain("McpEndpoints.ImageEditorName",
            "модуль не загружен — тулсета нет в реестре, и сервер в ход не едет");
        body.Should().NotContain("_currentTurn", "состояние хода не должно влиять на состав серверов");
        body.Should().NotContain("TurnDelegation", "гейт делегирования живёт в CallAsync тулсета");
        body.Should().NotContain("IsBusy", "идущий ход не должен влиять на состав серверов");
    }

    /// <summary>
    /// Сервер image-editor едет и в личные чаты, поэтому его контекст обязан быть в ЕДИНСТВЕННОЙ
    /// точке сборки LlmSessionContext (с S3-5 это TurnLaunchContextFactory.Compose; до неё таких
    /// мест было три в SessionManager, и сторож ловил забытую ветку «вне проекта»). Забытый сервер
    /// дал бы личному чату другой состав инструментов на первом ходу и после перезапуска процесса —
    /// «No such tool available».
    /// </summary>
    [SkippableFact]
    public void СерверРедактораКартинок_ВсеТочкиСборкиКонтекстаПередаютЕгоСинхронно()
    {
        var body = ContextConstructionPoint();

        body.Should().Contain("BuildImageEditorContext(", "точка сборки обязана собирать контекст image-editor");
        body.Should().Contain("ImageEditorMcp: imageEditorMcp", "точка сборки обязана передать его в LlmSessionContext");
        var active = body.IndexOf("HttpMcpActive:", StringComparison.Ordinal);
        active.Should().BeGreaterThan(0, "точка сборки обязана считать признак HttpMcpActive");
        var activeEnd = body.IndexOf("HttpMcpEnabledProvider", active, StringComparison.Ordinal);
        body[active..activeEnd].Should().Contain("imageEditorMcp",
            "без сервера в HttpMcpActive ход без прочих http-серверов уйдёт в прокси");
    }

    /// <summary>
    /// Сервер модуля «Звук» (ADR-021 §5) — по тем же правилам, что image-editor: свойства сессии,
    /// владельца и процесса (тулсет в реестре), а не хода, фокуса, режима и нитей.
    /// </summary>
    [SkippableFact]
    public void СерверЗвука_ГейтитсяПоФлагуИРеестру()
    {
        var path = FindSource("Services", "Sessions", "BuiltinMcpContexts.cs");
        Skip.If(path is null, "BuiltinMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal AudioEditorMcpContext? BuildAudioEditorContext");

        body.Should().NotContain("ProjectId", "сервер есть в любом чате владельца — проектном и личном");
        body.Should().NotContain("Thread", "фокус и нити звука не влияют на состав серверов");
        body.Should().Contain("McpEndpoints.AudioEditorName",
            "модуль не загружен — тулсета нет в реестре, и сервер в ход не едет");
        body.Should().NotContain("_currentTurn", "состояние хода не должно влиять на состав серверов");
        body.Should().NotContain("TurnDelegation", "гейт делегирования живёт в CallAsync тулсета");
        body.Should().NotContain("IsBusy", "идущий ход не должен влиять на состав серверов");
    }

    /// <summary>
    /// Сервер audio-editor едет и в личные чаты: он обязан быть в единственной точке сборки
    /// LlmSessionContext — иначе после перезапуска процесса личный чат теряет сервер
    /// («No such tool available»).
    /// </summary>
    [SkippableFact]
    public void СерверЗвука_ВсеТочкиСборкиКонтекстаПередаютЕгоСинхронно()
    {
        var body = ContextConstructionPoint();

        body.Should().Contain("BuildAudioEditorContext(", "точка сборки обязана собирать контекст audio-editor");
        body.Should().Contain("AudioEditorMcp: audioEditorMcp", "точка сборки обязана передать его в LlmSessionContext");
        var active = body.IndexOf("HttpMcpActive:", StringComparison.Ordinal);
        active.Should().BeGreaterThan(0, "точка сборки обязана считать признак HttpMcpActive");
        var activeEnd = body.IndexOf("HttpMcpEnabledProvider", active, StringComparison.Ordinal);
        body[active..activeEnd].Should().Contain("audioEditorMcp",
            "без сервера в HttpMcpActive ход без прочих http-серверов уйдёт в прокси");
    }

    /// <summary>
    /// Сервер модуля «Видео» (ADR-022 §5) — по тем же правилам, что audio-editor: свойства сессии, владельца и
    /// процесса (тулсет в реестре), а не хода, фокуса, поставщика и сцен.
    /// </summary>
    [SkippableFact]
    public void СерверВидео_ГейтитсяПоФлагуИРеестру()
    {
        var path = FindSource("Services", "Sessions", "BuiltinMcpContexts.cs");
        Skip.If(path is null, "BuiltinMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal VideoEditorMcpContext? BuildVideoEditorContext");

        body.Should().NotContain("ProjectId", "сервер есть в любом чате владельца — проектном и личном");
        body.Should().NotContain("Scene", "фокус и сцены видео не влияют на состав серверов");
        body.Should().Contain("McpEndpoints.VideoEditorName",
            "модуль не загружен — тулсета нет в реестре, и сервер в ход не едет");
        body.Should().NotContain("_currentTurn", "состояние хода не должно влиять на состав серверов");
        body.Should().NotContain("TurnDelegation", "гейт делегирования живёт в CallAsync тулсета");
        body.Should().NotContain("IsBusy", "идущий ход не должен влиять на состав серверов");
    }

    /// <summary>
    /// Сервер video-editor едет и в личные чаты: он обязан быть в единственной точке сборки
    /// LlmSessionContext — иначе после перезапуска процесса личный чат теряет сервер
    /// («No such tool available»).
    /// </summary>
    [SkippableFact]
    public void СерверВидео_ВсеТочкиСборкиКонтекстаПередаютЕгоСинхронно()
    {
        var body = ContextConstructionPoint();

        body.Should().Contain("BuildVideoEditorContext(", "точка сборки обязана собирать контекст video-editor");
        body.Should().Contain("VideoEditorMcp: videoEditorMcp", "точка сборки обязана передать его в LlmSessionContext");
        var active = body.IndexOf("HttpMcpActive:", StringComparison.Ordinal);
        active.Should().BeGreaterThan(0, "точка сборки обязана считать признак HttpMcpActive");
        var activeEnd = body.IndexOf("HttpMcpEnabledProvider", active, StringComparison.Ordinal);
        body[active..activeEnd].Should().Contain("videoEditorMcp",
            "без сервера в HttpMcpActive ход без прочих http-серверов уйдёт в прокси");
    }

    /// <summary>
    /// Сервер «Контекст чата» (ADR-023 §3.2): свойства сессии, владельца и процесса (флаг composer-context-row,
    /// тулсет в реестре), а не хода и не содержимого контекста.
    /// </summary>
    [SkippableFact]
    public void СерверКонтекстаЧата_ГейтитсяПоРеестру()
    {
        var path = FindSource("Services", "Sessions", "BuiltinMcpContexts.cs");
        Skip.If(path is null, "BuiltinMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal TurnContextMcpContext? BuildTurnContextContext");

        body.Should().NotContain("ProjectId", "сервер есть в любом чате владельца — проектном и личном");
        body.Should().NotContain("Context.Get", "содержимое контекста не влияет на состав серверов");
        body.Should().NotContain("ComposerContextRow", "флаг снят: сервер едет всегда");
        body.Should().Contain("McpEndpoints.TurnContextName", "тулсета нет в реестре — сервер в ход не едет");
        body.Should().NotContain("_currentTurn", "состояние хода не должно влиять на состав серверов");
        body.Should().NotContain("TurnDelegation", "гейт делегирования живёт в CallAsync тулсета");
        body.Should().NotContain("IsBusy", "идущий ход не должен влиять на состав серверов");
    }

    /// <summary>
    /// Сервер turn-context едет и в личные чаты: он обязан быть в единственной точке сборки
    /// LlmSessionContext — иначе после перезапуска процесса чат теряет сервер
    /// («No such tool available»).
    /// </summary>
    [SkippableFact]
    public void СерверКонтекстаЧата_ВсеТочкиСборкиКонтекстаПередаютЕгоСинхронно()
    {
        var body = ContextConstructionPoint();

        body.Should().Contain("BuildTurnContextContext(", "точка сборки обязана собирать контекст turn-context");
        body.Should().Contain("TurnContextMcp: turnContextMcp", "точка сборки обязана передать его в LlmSessionContext");
        var active = body.IndexOf("HttpMcpActive:", StringComparison.Ordinal);
        active.Should().BeGreaterThan(0, "точка сборки обязана считать признак HttpMcpActive");
        var activeEnd = body.IndexOf("HttpMcpEnabledProvider", active, StringComparison.Ordinal);
        body[active..activeEnd].Should().Contain("turnContextMcp",
            "без сервера в HttpMcpActive ход без прочих http-серверов уйдёт в прокси");
    }

    /// <summary>
    /// ToolsFor тулсета turn-context не читает стор контекста: содержимое (основной объект, референсы) не должно
    /// менять tools/list — иначе сигнатура запуска мерцает, и процесс CLI перезапускается со всеми серверами.
    /// </summary>
    [SkippableFact]
    public void ТулсетКонтекстаЧата_ToolsForНеЧитаетСтор()
    {
        var path = FindSource("Services", "Mcp", "Http", "TurnContextToolset.cs");
        Skip.If(path is null, "TurnContextToolset.cs не найден (сборка вне дерева репозитория)");
        var source = File.ReadAllText(path!).Replace("\r\n", "\n");

        var start = source.IndexOf("public IReadOnlyList<McpToolSchema> ToolsFor(", StringComparison.Ordinal);
        start.Should().BeGreaterThan(0, "ToolsFor обязан существовать");
        var end = source.IndexOf("\n    public Task<McpToolCallResult> CallAsync", start, StringComparison.Ordinal);
        end.Should().BeGreaterThan(start);
        var toolsFor = source[start..end];

        toolsFor.Should().NotContain("store", "ToolsFor не читает стор контекста");

        // TryResolve (его зовёт ToolsFor) тоже стор не читает
        var resolveAt = source.IndexOf("private bool TryResolve(", StringComparison.Ordinal);
        resolveAt.Should().BeGreaterThan(0);
        var resolveEnd = source.IndexOf("\n    private static McpToolCallResult Deny", resolveAt, StringComparison.Ordinal);
        source[resolveAt..resolveEnd].Should().NotContain("store.", "резолв хвоста не читает стор контекста");
        source[resolveAt..resolveEnd].Should().NotContain("_currentTurn");
    }

    /// <summary>
    /// Список инструментов turn-context без карточки разрешения совпадает со схемами тулсета по именам.
    /// </summary>
    [Fact]
    public void ТулсетКонтекстаЧата_АвторазрешённыеИнструментыСовпадаютСоСхемами()
    {
        var schemas = ClaudeHomeServer.Services.Mcp.Http.TurnContextToolset.Schemas.Select(t => t.Name).ToList();
        var allowed = ClaudeHomeServer.Services.ChatContext.TurnContextAgentTools.AutoAllowTools
            .Select(n => n.Replace("mcp__turn-context__", "")).ToList();

        allowed.Should().BeEquivalentTo(schemas);
        ClaudeHomeServer.Services.ChatContext.TurnContextAgentTools.AutoAllowTools
            .Should().OnlyContain(n => n.StartsWith("mcp__" + ClaudeHomeServer.Services.McpEndpoints.TurnContextName + "__"));
    }

    /// <summary>
    /// Провайдер сабагентов-консультантов (pmem-серверы + --add-dir) гейтится тем же
    /// ConsultantsEnabled, а не собственной копией правила.
    /// </summary>
    [SkippableFact]
    public void ПровайдерКонсультантов_ГейтитсяЧерезConsultantsEnabled()
    {
        var path = FindSource("Services", "Sessions", "PersonaLayerBuilder.cs");
        Skip.If(path is null, "PersonaLayerBuilder.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal Func<PersonaAgentsContext?>? BuildPersonaAgentsProvider");

        body.Should().Contain("ConsultantsEnabled(");
    }

    /// <summary>
    /// Механический сторож для http-тулсетов (ADR-012, волна 2.1 пункт B): тела ToolsFor
    /// не читают состояние хода. McpHttpTransportTests законно разрешил SessionManager в
    /// КОНСТРУКТОРАХ тулсетов (GetOwned и гейт в CallAsync — свойства сессии), но если
    /// SessionManager попадёт в состав ToolsFor и оттуда дернуть GetActiveTurnDelegation,
    /// состав tools/list начнёт мерцать между ходами — то же, что инвариант выше, только
    /// на новой поверхности. Волна 3 пишется копированием: сторож ставится ДО неё.
    /// </summary>
    [SkippableFact]
    public void СоставToolsFor_Тулсетов_НеЧитаетСостояниеХода()
    {
        var dir = FindDir("Services", "Mcp", "Http");
        Skip.If(dir is null, "Services/Mcp/Http не найден (сборка вне дерева репозитория)");
        // Тулсеты модулей живут в своих сборках (ADR-018 §10.2) — их тела проверяются тем же правилом
        var imageEditor = FindDirIn("ClaudeHomeServer.ImageEditor", "Mcp");
        imageEditor.Should().NotBeNull("тулсет редактора картинок обязан попасть в проверку тел ToolsFor");
        var audioEditor = FindDirIn("ClaudeHomeServer.AudioEditor", "Mcp");
        audioEditor.Should().NotBeNull("тулсет модуля «Звук» обязан попасть в проверку тел ToolsFor");
        var videoEditor = FindDirIn("ClaudeHomeServer.VideoEditor", "Mcp");
        videoEditor.Should().NotBeNull("тулсет модуля «Видео» обязан попасть в проверку тел ToolsFor");
        var plugins = FindDirIn("ClaudeHomeServer.Plugins", "Mcp");
        plugins.Should().NotBeNull("тулсет плагинов обязан попасть в проверку тел ToolsFor");
        var files = Directory.GetFiles(dir!.FullName, "*.cs")
            .Concat(Directory.GetFiles(imageEditor!.FullName, "*.cs"))
            .Concat(Directory.GetFiles(audioEditor!.FullName, "*.cs"))
            .Concat(Directory.GetFiles(videoEditor!.FullName, "*.cs"))
            .Concat(Directory.GetFiles(plugins!.FullName, "*.cs"))
            .ToList();
        files.Should().Contain(f => Path.GetFileName(f) == "ImageEditorToolset.cs");
        files.Should().Contain(f => Path.GetFileName(f) == "AudioEditorToolset.cs");
        files.Should().Contain(f => Path.GetFileName(f) == "VideoEditorToolset.cs");
        files.Should().Contain(f => Path.GetFileName(f) == "PluginsToolset.cs");

        var checkedAny = false;
        foreach (var file in files)
        {
            var source = File.ReadAllText(file);
            // Только РЕАЛИЗАЦИИ (public-члены классов): декларация интерфейса в
            // IMcpToolset.cs следующего члена не имеет и в проверке не нуждается
            var decl = source.Split('\n')
                .Select((line, i) => (Line: line, Index: (int?)i))
                .FirstOrDefault(l => l.Line.Contains("ToolsFor(McpToolCallContext", StringComparison.Ordinal)
                    && l.Line.Contains("public", StringComparison.Ordinal));
            if (decl.Line is null) continue;
            checkedAny = true;
            var start = source.IndexOf(decl.Line, StringComparison.Ordinal);

            // Тело метода — до ближайшего следующего члена класса (отступ-4 модификатор);
            // ToolsFor у тулсетов короткий, за ним сразу CallAsync или хелпер
            var end = new[]
            {
                source.IndexOf("\n    public ", start, StringComparison.Ordinal),
                source.IndexOf("\n    private ", start, StringComparison.Ordinal),
                source.IndexOf("\n    internal ", start, StringComparison.Ordinal),
            }.Where(b => b > start).DefaultIfEmpty(-1).Min();
            end.Should().BeGreaterThan(start, $"за ToolsFor в {Path.GetFileName(file)} обязан идти следующий член");

            var body = string.Join('\n', source[start..end].Split('\n')
                .Where(l => !l.TrimStart().StartsWith("//", StringComparison.Ordinal)));
            var name = Path.GetFileName(file);
            body.Should().NotContain("GetActiveTurnDelegation",
                $"{name}: глубина делегирования — свойство ХОДА, состав tools/list обязан жить без него");
            body.Should().NotContain("TurnDelegation",
                $"{name}: гейт делегирования живёт в CallAsync, не в составе");
            body.Should().NotContain("_currentTurn",
                $"{name}: состояние хода не должно влиять на состав инструментов");
        }
        checkedAny.Should().BeTrue("хотя бы один тулсет с ToolsFor обязан существовать");

        // ToolsFor тулсетов tests и dev делегирует составу ProjectRunCaller.TryResolveSession: его
        // тело — тоже часть состава, хоть и живёт в другом файле и не в методе ToolsFor
        var caller = files.SingleOrDefault(f => Path.GetFileName(f) == "ProjectRunCaller.cs");
        caller.Should().NotBeNull("общая часть тулсетов tests и dev обязана попасть в проверку");
        var resolve = MethodBody(File.ReadAllText(caller!), "public bool TryResolveSession(McpToolCallContext");
        foreach (var forbidden in new[] { "GetActiveTurnDelegation", "TurnDelegation", "_currentTurn", "IsBusy" })
            resolve.Should().NotContain(forbidden,
                "ProjectRunCaller.TryResolveSession решает состав tools/list тулсетов tests и dev — без состояния хода");
    }

    /// <summary>
    /// Состав tools/list тулсета «Видео» (ADR-022 §5) решается только сессией, флагом владельца и настройкой
    /// инстанса VideoEditor:AgentLaunch. Общий сторож выше ловит чтение состояния хода; этот — ещё и чтение
    /// фокуса, сцен, нитей, поставщиков и фильмов: от них состав зависеть не вправе, иначе процесс CLI
    /// перезапустится со ВСЕМИ MCP-серверами («Stream closed», «No such tool available»).
    /// </summary>
    [SkippableFact]
    public void СоставToolsFor_Видео_НеЧитаетФокусСценыНитиПоставщиковИФильмы()
    {
        var path = FindSourceIn("ClaudeHomeServer.VideoEditor", "Mcp", "VideoEditorToolset.cs");
        Skip.If(path is null, "VideoEditorToolset.cs не найден (сборка вне дерева репозитория)");
        var source = File.ReadAllText(path!);

        string[] forbidden = ["Store", "Focus", "Scene", "_threads", "_scenes", "_jobs", "_prefs", "_films", "_engines", "_saver", "_assembler"];
        foreach (var signature in new[]
        {
            "public IReadOnlyList<McpToolSchema> ToolsFor(McpToolCallContext",
            "private IReadOnlyList<McpToolSchema> ToolsOfInstance",
            "private bool TryResolve(McpToolCallContext",
        })
        {
            var body = MethodBody(source, signature);
            foreach (var word in forbidden)
                body.Should().NotContain(word, $"{signature}: состав не вправе зависеть от «{word}»");
        }
    }

    /// <summary>
    /// Тулсет архитектуры живёт в вертикали (ClaudeHomeServer.Architecture), вне папки,
    /// которую обходит сторож выше, — поэтому свой сторож: состав ToolsFor решается только
    /// по владельцу и сессии (флаг, привязка персоны), а не по ходу.
    /// </summary>
    [SkippableFact]
    public void СоставToolsFor_ТулсетаАрхитектуры_НеЧитаетСостояниеХода()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        string? path = null;
        while (dir is not null && path is null)
        {
            var candidate = Path.Combine(dir.FullName, "backend", "ClaudeHomeServer.Architecture",
                "Services", "Architecture", "ArchitectureToolset.cs");
            if (File.Exists(candidate)) path = candidate;
            dir = dir.Parent;
        }
        Skip.If(path is null, "ArchitectureToolset.cs не найден (сборка вне дерева репозитория)");

        var source = File.ReadAllText(path!);
        var start = source.IndexOf("public IReadOnlyList<McpToolSchema> ToolsFor(", StringComparison.Ordinal);
        start.Should().BeGreaterThan(0, "ToolsFor обязан существовать");
        var end = source.IndexOf("\n    public ", start + 1, StringComparison.Ordinal);
        end.Should().BeGreaterThan(start);
        var resolve = source.IndexOf("private bool TryResolve(", StringComparison.Ordinal);
        resolve.Should().BeGreaterThan(0, "резолв состава обязан существовать");
        var resolveEnd = source.IndexOf("\n    // ", resolve, StringComparison.Ordinal);

        foreach (var body in new[] { source[start..end], source[resolve..resolveEnd] })
        {
            body.Should().NotContain("TurnDelegation", "гейт делегирования живёт в CallAsync, не в составе");
            body.Should().NotContain("_currentTurn", "состояние хода не должно влиять на состав инструментов");
        }
        source[resolve..resolveEnd].Should().Contain("IsServerToolEnabled(",
            "Off-привязка персоны tool:architecture — та же точка, что в SessionManager");
    }

    /// <summary>
    /// Репетитор детского режима (К3, разрез «Знания репетитора» §3): сервер tutor объявляется ТОЛЬКО
    /// ребёнку — по владельцу (IsChild) и allow-list, а НЕ через Gate(...): у взрослого AllowsServer = true
    /// для любого сервера, и tutor объявился бы всем. Решение — свойство владельца, ход его не меняет;
    /// контекст обязан ехать в LlmSessionContext и в признак http-транспорта хода.
    /// </summary>
    [SkippableFact]
    public void СерверРепетитора_ОбъявляетсяПоIsChildИAllowList_НеЧерезGate()
    {
        var compose = ContextConstructionPoint().Replace("\r\n", "\n");

        compose.Should().Contain("childGate.IsChild(ownerId)", "объявление — по признаку ребёнка");
        compose.Should().Contain("ChildModeAllowList.AllowsServer(\"tutor\")", "и только пока у сервера есть пара в allow-list");
        compose.Should().Contain("BuildTutorContext(");
        compose.Should().NotContain("Gate(\"tutor\"", "через Gate взрослый получил бы tutor");
        compose.Should().Contain("TutorMcp: tutorMcp", "контекст обязан доехать до ClaudeSession");
        Regex.IsMatch(compose, @"HttpMcpActive\([^;]*tutorMcp").Should().BeTrue(
            "признак http-транспорта хода (NO_PROXY) учитывает tutor");
    }

    /// <summary>
    /// Тулсет репетитора лежит в Main, но своя пара сторожей: состав ToolsFor решается только по владельцу
    /// и сессии (шаги 1–4 §3 — TryResolve, там же сверка И1-бис той же функцией LaunchMismatch), не по ходу;
    /// гейт делегирования и состояние хода в состав не входят.
    /// </summary>
    [SkippableFact]
    public void СоставToolsFor_ТулсетаРепетитора_НеЧитаетСостояниеХода()
    {
        var path = FindSource("Services", "Mcp", "Http", "TutorToolset.cs");
        Skip.If(path is null, "TutorToolset.cs не найден (сборка вне дерева репозитория)");

        var source = File.ReadAllText(path!).Replace("\r\n", "\n");
        var toolsFor = MethodBody(source, "public IReadOnlyList<McpToolSchema> ToolsFor(");
        var resolve = MethodBody(source, "private bool TryResolve(");

        toolsFor.Should().Contain("TryResolve(", "состав — результат резолва владельца и сессии");
        foreach (var body in new[] { toolsFor, resolve })
        {
            body.Should().NotContain("TurnDelegation", "гейт делегирования живёт в CallAsync, не в составе");
            body.Should().NotContain("_currentTurn", "состояние хода не должно влиять на состав инструментов");
        }
        resolve.Should().Contain("LaunchMismatch(", "сверка И1-бис — той же функцией, что на запуске хода, второй сверки нет");
        var code = string.Join('\n', source.Split('\n').Where(l => !l.TrimStart().StartsWith("//", StringComparison.Ordinal)));
        code.Should().NotContain("dataset_id", "в схеме нет аргумента-источника: fail-closed построен отсутствием параметра");
    }

    /// <summary>
    /// Единая формула mentions для http-ветки (блокер приёмки волны 2.1): и tools/list
    /// тулсета, и отпечаток сигнатуры запуска (mentionsForShape в ClaudeSession) обязаны
    /// читать MentionsToolsEnabled — «MentionsHint is not null» расходился с составом при
    /// единственной персоне владельца (подсказка гаснет, инструмент остаётся).
    /// </summary>
    [Fact]
    public void ShapeПерсон_ЧитаетЕдинуюФормулуMentions()
    {
        var path = FindSource();
        path.Should().NotBeNull(
            "ClaudeSession.cs не найден ни по одному из ожидаемых путей: "
            + "backend/ClaudeHomeServer.Llm/Claude/ (новый) или "
            + "backend/ClaudeHomeServer/Services/Llm/Claude/ (старый)");

        var source = File.ReadAllText(path!);
        var start = source.IndexOf("mentionsForShape", StringComparison.Ordinal);
        start.Should().BeGreaterThan(0, "построение mentions-бита shape обязано существовать");
        // Оператор многострочный (тернарник) — берём его целиком до точки с запятой
        var end = source.IndexOf(';', start);
        var statement = end > start ? source[start..end] : "";
        statement.Should().Contain("MentionsToolsEnabled",
            "shape читает ту же формулу, что и tools/list (SessionManager.MentionsToolsEnabled "
            + "через PersonasMcpContext), — иначе холостой перезапуск процесса CLI");
        statement.Should().NotContain("MentionsHint",
            "MentionsHint — про текст промпта, а не про состав: гаснет при единственной "
            + "персоне владельца, тогда как persona_ask остаётся");
    }

    /// <summary>
    /// Белый список инструментов профиля провайдера (KeepMcpTools) режет состав tools/list —
    /// значит обязан решаться ТОЛЬКО по свойствам сессии: сессия-вызыватель → её эффективная
    /// модель → провайдер. Любое обращение к состоянию хода здесь означало бы мерцание состава
    /// между ходами и перезапуск процесса CLI со всеми MCP-серверами.
    /// </summary>
    [SkippableFact]
    public void ФильтрKeepMcpTools_РешаетсяПоСессииАНеПоХоду()
    {
        var path = FindSource("Services", "Mcp", "Http", "McpToolWhitelist.cs");
        Skip.If(path is null, "McpToolWhitelist.cs не найден (сборка вне дерева репозитория)");

        var code = string.Join('\n', File.ReadAllText(path!).Split('\n')
            .Where(l => !l.TrimStart().StartsWith("//", StringComparison.Ordinal)
                && !l.TrimStart().StartsWith("///", StringComparison.Ordinal)));

        code.Should().Contain("GetOwned(",
            "профиль резолвится по сессии-вызывателю, изолированной по владельцу токена");
        code.Should().Contain("LightProfileFor(",
            "профиль выводится из эффективной модели И персоны сессии — единой точкой резолва, "
            + "той же, что у ClaudeSession (иначе состав MCP и фильтр разъедутся)");
        code.Should().Contain("personas.Get(",
            "признак «Облегчённый контекст» — свойство персоны СЕССИИ, а не хода");
        code.Should().NotContain("ResolveByModel(",
            "своей копии резолва профиля здесь быть не должно");
        code.Should().NotContain("GetActiveTurnDelegation",
            "глубина делегирования — свойство ХОДА: гейт делегирования живёт отдельно");
        code.Should().NotContain("TurnDelegation",
            "состояние делегирования не смеет влиять на состав инструментов");
        code.Should().NotContain("_currentTurn",
            "состояние хода не должно влиять на состав инструментов");
    }

    private static DirectoryInfo? FindDirIn(string assembly, params string[] relative)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine([dir.FullName, "backend", assembly, .. relative]);
            if (Directory.Exists(candidate)) return new DirectoryInfo(candidate);
            dir = dir.Parent;
        }
        return null;
    }

    // Каталог по пути от корня репозитория (FindSource ищет файл — этот ищет папку)
    private static DirectoryInfo? FindDir(params string[] relative)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine([dir.FullName, "backend", "ClaudeHomeServer", .. relative]);
            if (Directory.Exists(candidate)) return new DirectoryInfo(candidate);
            dir = dir.Parent;
        }
        return null;
    }

    // --- personas-server: personas_set_default безусловно в tools/list ---

    private static string? FindMcpServer(string server)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(dir.FullName, "mcp", server, "index.js");
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        return null;
    }

    // tools/list живого personas-server с заданными env (паттерн NotesAndTasksMcpServerToolsTests).
    // null — node недоступен (тест скипается).
    private static IReadOnlyList<string>? ListPersonasTools(string serverPath,
        params (string Key, string Value)[] env)
    {
        var psi = new System.Diagnostics.ProcessStartInfo
        {
            FileName = "node",
            ArgumentList = { serverPath },
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        // Бэкенд не нужен: tools/list считается из env, в сеть сервер не ходит
        psi.Environment["PERSONAS_API_URL"] = "http://127.0.0.1:1";
        psi.Environment["PERSONAS_API_TOKEN"] = "test";
        foreach (var (key, value) in env) psi.Environment[key] = value;

        System.Diagnostics.Process? proc;
        try { proc = System.Diagnostics.Process.Start(psi); }
        catch (Exception ex) { Skip.If(true, $"node недоступен: {ex.Message}"); return null; }
        Skip.If(proc is null, "не удалось запустить node");

        using (proc!)
        {
            proc.StandardInput.WriteLine("""{"jsonrpc":"2.0","id":1,"method":"tools/list"}""");
            proc.StandardInput.Flush();

            var line = proc.StandardOutput.ReadLine();
            proc.StandardInput.Close();
            if (!proc.WaitForExit(10_000)) proc.Kill(entireProcessTree: true);

            line.Should().NotBeNullOrWhiteSpace("сервер обязан ответить на tools/list");
            using var doc = System.Text.Json.JsonDocument.Parse(line!);
            return doc.RootElement.GetProperty("result").GetProperty("tools")
                .EnumerateArray()
                .Select(t => t.GetProperty("name").GetString()!)
                .ToList();
        }
    }

    /// <summary>
    /// personas_set_default обязан присутствовать в tools/list ВСЕГДА — даже с выключенными
    /// модулями manage/automation и аварийным PERSONAS_WRITE=0 (инвариант стабильности состава:
    /// ограничение живёт на бэкенде — вызов разрешён только онбординг-сессии).
    /// </summary>
    [SkippableFact]
    public void PersonasSetDefault_ВСоставеВсегда_ДажеБезМодулей()
    {
        var serverPath = FindMcpServer("personas-server");
        Skip.If(serverPath is null, "mcp/personas-server/index.js не найден");

        var tools = ListPersonasTools(serverPath!,
            ("PERSONAS_WRITE", "0"), ("PERSONAS_MANAGE", "0"), ("PERSONAS_AUTOMATION", "0"));
        if (tools is null) return;

        tools.Should().Contain("personas_set_default");
        // Ядро сервера на месте — разрез модулей его не задел
        tools.Should().Contain("personas_list").And.Contain("personas_get");
    }

    /// <summary>И в полном составе (все модули включены) инструмент никуда не девается.</summary>
    [SkippableFact]
    public void PersonasSetDefault_ВСоставе_СМодулями()
    {
        var serverPath = FindMcpServer("personas-server");
        Skip.If(serverPath is null, "mcp/personas-server/index.js не найден");

        var tools = ListPersonasTools(serverPath!);
        if (tools is null) return;

        tools.Should().Contain("personas_set_default").And.Contain("personas_create");
    }

    // --- memory-server: секция dossier_lookup/dossier_get (этап 2, ADR-004 §5) ---

    // tools/list живого memory-server с заданными env. Бэкенд не нужен: состав считается из
    // env, в сеть сервер не ходит. null — node недоступен (тест скипается).
    private static IReadOnlyList<string>? ListMemoryTools(params (string Key, string Value)[] env)
    {
        var serverPath = FindMcpServer("memory-server");
        Skip.If(serverPath is null, "mcp/memory-server/index.js не найден");

        var psi = new System.Diagnostics.ProcessStartInfo
        {
            FileName = "node",
            ArgumentList = { serverPath },
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        psi.Environment["MEMORY_API_URL"] = "http://127.0.0.1:1";
        psi.Environment["MEMORY_API_TOKEN"] = "test";
        foreach (var (key, value) in env) psi.Environment[key] = value;

        System.Diagnostics.Process? proc;
        try { proc = System.Diagnostics.Process.Start(psi); }
        catch (Exception ex) { Skip.If(true, $"node недоступен: {ex.Message}"); return null; }
        Skip.If(proc is null, "не удалось запустить node");

        using (proc!)
        {
            proc.StandardInput.WriteLine("""{"jsonrpc":"2.0","id":1,"method":"tools/list"}""");
            proc.StandardInput.Flush();

            var line = proc.StandardOutput.ReadLine();
            proc.StandardInput.Close();
            if (!proc.WaitForExit(10_000)) proc.Kill(entireProcessTree: true);

            line.Should().NotBeNullOrWhiteSpace("сервер обязан ответить на tools/list");
            using var doc = System.Text.Json.JsonDocument.Parse(line!);
            return doc.RootElement.GetProperty("result").GetProperty("tools")
                .EnumerateArray()
                .Select(t => t.GetProperty("name").GetString()!)
                .ToList();
        }
    }

    /// <summary>
    /// Секция dossier_* включается ТОЛЬКО связкой «проект чата + MEMORY_DOSSIER_TOOLS=1» —
    /// оба входа решаются на старте сессии (env) и от свойств хода не зависят. Тест держит
    /// саму связку: выпадение любой оси (секция в чате вне проекта, секция без env) молча
    /// меняло бы состав tools/list между «одинаковыми» ходами — грабли, ради которых
    /// существует этот сторож.
    /// </summary>
    [SkippableFact]
    public void MemoryDossierСекция_ВключаетсяПроектомИEnvДосье()
    {
        var tools = ListMemoryTools(
            ("MEMORY_PERSONA_ID", "p1"), ("MEMORY_PROJECT_ID", "proj1"), ("MEMORY_DOSSIER_TOOLS", "1"));
        if (tools is null) return;

        tools.Should().Contain("dossier_lookup").And.Contain("dossier_get");
        // Ядро сервера на месте — команда и личная память не задеты
        tools.Should().Contain("memory_remember").And.Contain("team_memory_list");
    }

    [SkippableFact]
    public void MemoryDossierСекция_БезEnvДосье_СекцииНет()
    {
        var tools = ListMemoryTools(
            ("MEMORY_PERSONA_ID", "p1"), ("MEMORY_PROJECT_ID", "proj1"), ("MEMORY_DOSSIER_TOOLS", "0"));
        if (tools is null) return;

        tools.Should().NotContain("dossier_lookup").And.NotContain("dossier_get",
            "MEMORY_DOSSIER_TOOLS=0 — секции быть не должно");
        tools.Should().Contain("memory_remember", "остальной состав не пострадал");
    }

    [SkippableFact]
    public void MemoryDossierСекция_ВнепроектныйЧат_СекцииНет()
    {
        var tools = ListMemoryTools(("MEMORY_PERSONA_ID", "p1"), ("MEMORY_DOSSIER_TOOLS", "1"));
        if (tools is null) return;

        tools.Should().NotContain("dossier_lookup",
            "паспорта — данные проекта: в чате вне проекта секции нет, даже с флагом владельца");
    }

    // --- workspace-server: базовый инструмент context_list (фича chat-context) ---

    // tools/list живого workspace-server с заданными env. Бэкенд не нужен: состав считается
    // из env, в сеть сервер не ходит. null — node недоступен (тест скипается).
    private static IReadOnlyList<string>? ListWorkspaceTools(params (string Key, string Value)[] env)
    {
        var serverPath = FindMcpServer("workspace-server");
        Skip.If(serverPath is null, "mcp/workspace-server/index.js не найден");

        var psi = new System.Diagnostics.ProcessStartInfo
        {
            FileName = "node",
            ArgumentList = { serverPath! },
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        psi.Environment["WORKSPACE_API_URL"] = "http://127.0.0.1:1";
        psi.Environment["WORKSPACE_API_TOKEN"] = "test";
        foreach (var (key, value) in env) psi.Environment[key] = value;

        System.Diagnostics.Process? proc;
        try { proc = System.Diagnostics.Process.Start(psi); }
        catch (Exception ex) { Skip.If(true, $"node недоступен: {ex.Message}"); return null; }
        Skip.If(proc is null, "не удалось запустить node");

        using (proc!)
        {
            proc.StandardInput.WriteLine("""{"jsonrpc":"2.0","id":1,"method":"tools/list"}""");
            proc.StandardInput.Flush();

            var line = proc.StandardOutput.ReadLine();
            proc.StandardInput.Close();
            if (!proc.WaitForExit(10_000)) proc.Kill(entireProcessTree: true);

            line.Should().NotBeNullOrWhiteSpace("сервер обязан ответить на tools/list");
            using var doc = System.Text.Json.JsonDocument.Parse(line!);
            return doc.RootElement.GetProperty("result").GetProperty("tools")
                .EnumerateArray()
                .Select(t => t.GetProperty("name").GetString()!)
                .ToList();
        }
    }

    // Полный набор секций workspace-server (как у персоны со всеми привязками)
    private const string AllWorkspaceSections =
        "projects,files,knowledge,search,chats,git,git_write,knowledge_bases,destructive,deploy";

    /// <summary>
    /// context_list — БАЗОВЫЙ инструмент (BASE_TOOLS): он про сам чат, а не про доступ в
    /// проекты, и от набора секций не зависит. Персона с одной секцией search и персона со
    /// всем набором обязаны видеть его одинаково — иначе состав tools/list начал бы зависеть
    /// от привязок так, как модель этого не ждёт.
    /// </summary>
    [SkippableTheory]
    [InlineData("search")]
    [InlineData(AllWorkspaceSections)]
    public void ContextList_ВСоставеПриЛюбомНабореСекций(string sections)
    {
        var tools = ListWorkspaceTools(
            ("WORKSPACE_SECTIONS", sections), ("WORKSPACE_CHAT_CONTEXT", "1"));
        if (tools is null) return;

        tools.Should().Contain("context_list");
        // Секционный состав при этом остался на месте — базовый инструмент его не подменил
        tools.Should().Contain("search_unified");
        if (sections != "search") tools.Should().Contain("files_read");
    }

    /// <summary>
    /// Откат на stdio-скрипт: WORKSPACE_CHAT_CONTEXT=0 прячет инструмент у самого скрипта
    /// (бэкенд выставляет всегда «1»).
    /// </summary>
    [SkippableTheory]
    [InlineData("search")]
    [InlineData(AllWorkspaceSections)]
    public void ContextList_БезФлагаВладельца_ИнструментаНет(string sections)
    {
        var tools = ListWorkspaceTools(
            ("WORKSPACE_SECTIONS", sections), ("WORKSPACE_CHAT_CONTEXT", "0"));
        if (tools is null) return;

        tools.Should().NotContain("context_list",
            "env WORKSPACE_CHAT_CONTEXT=0 — stdio-скрипт инструмент не отдаёт");
        tools.Should().Contain("search_unified", "остальной состав не пострадал");
    }

    /// <summary>
    /// context_list безусловно входит в состав wsp-сервера: BuildWorkspaceContext не зависит ни
    /// от флагов, ни от свойств хода, ни от непустоты контекста — мерцание состава между
    /// ходами убивало бы процесс CLI.
    /// </summary>
    [SkippableFact]
    public void ContextList_СоставНеЗависитОтХода()
    {
        var path = FindSource("Services", "Sessions", "ExternalMcpContexts.cs");
        Skip.If(path is null, "ExternalMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!),
            "internal WorkspaceMcpContext? BuildWorkspaceContext");

        body.Should().NotContain("ChatContext",
            "гейта фич-флага chat-context больше нет — инструмент в составе всегда");
        body.Should().NotContain(".Context",
            "содержимое контекста чата не смеет решать состав инструментов");
        body.Should().NotContain("_currentTurn",
            "состояние хода не должно влиять на состав инструментов рабочего пространства");
    }

    /// <summary>
    /// Секция dossier_* в BuildMemoryContext включена безусловно (DossierToolsEnabled: true),
    /// а не по свойствам хода — значение уезжает в env MEMORY_DOSSIER_TOOLS и входит в
    /// отпечаток состава (shapes memory), значит мерцание между ходами убивало бы процесс CLI.
    /// </summary>
    [SkippableFact]
    public void MemoryDossierГейт_ВсегдаВключенаАНеХодом()
    {
        var path = FindSource("Services", "Sessions", "BuiltinMcpContexts.cs");
        Skip.If(path is null, "BuiltinMcpContexts.cs не найден (сборка вне дерева репозитория)");

        var body = MethodBody(File.ReadAllText(path!), "internal MemoryMcpContext BuildMemoryContext");

        body.Should().Contain("DossierToolsEnabled: true",
            "секция dossier_* включена всегда (флаг change-dossiers-recall снят) и не зависит от хода");
        body.Should().Contain("FeatureFlagKeys.Spheres",
            "секция sphere_memory_* гейтится флагом владельца spheres, а не членством проекта");
        body.Should().NotContain("SphereOf",
            "членство проекта в сфере не смеет влиять на состав инструментов (перенос проекта перезапускал бы CLI)");
        body.Should().Contain("IsEnabled(",
            "решение принимает FeatureFlagService.IsEnabled по владельцу сессии");
        body.Should().NotContain("_currentTurn",
            "состояние хода не должно влиять на состав инструментов памяти");
    }

    /// <summary>
    /// Руки локального проекта (ADR-016 §7) — свойство чата: маркер рук, запреты HandsTurnRules и
    /// режим прав входят в сигнатуру запуска. Два хода одного чата с руками обязаны дать ОДНУ
    /// сигнатуру — иначе каждый ход перезапускал бы CLI со всеми MCP (и с мостом рук).
    /// </summary>
    [Fact]
    public async Task РукиВключены_ДваХода_ОднаСигнатура()
    {
        using var h = new HandsTurnHarness(true,
            mode: ClaudeHomeServer.Models.ClaudeMode.Bypass);
        var first = await h.RunTurnAsync("первый ход");
        var second = await h.RunTurnAsync("второй ход, другой текст");

        first.McpServers!.ContainsKey(ClaudeHomeServer.Protocol.DeviceExecPlaceholders.HandsServerName)
            .Should().BeTrue("кейс про чат с руками");
        first.Signature.Should().NotBeNullOrEmpty();
        second.Signature.Should().Be(first.Signature,
            "руки — свойство чата, а не хода: сигнатура запуска между ходами не мерцает");
    }

    private static LlmProviderRegistry PilotProviders() => new(new ConfigurationBuilder()
        .AddJsonFile(FindSource("appsettings.json") ?? throw new FileNotFoundException("Не найден отгружаемый appsettings.json"))
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["LlmProviders:LightProfile:McpPilot:Enabled"] = "true",
        }).Build());

    private const string PilotBaseMcp = """
        { "mcpServers": {
            "wsp": { "type": "http", "url": "http://localhost:5999/legacy-wsp" },
            "external-test": { "type": "http", "url": "http://localhost:5999/external-test" }
        } }
        """;

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task БазовыйMcpConfig_НедоступенТолькоПилоту(bool light)
    {
        using var h = new HandsTurnHarness(false, providers: PilotProviders(), baseMcpJson: PilotBaseMcp,
            persona: new ClaudeHomeServer.Models.Persona { Name = "Когорта", LightContext = light });
        var turn = await h.RunTurnAsync();

        if (light)
        {
            // У сессии только widgets (отрезан). Пустой итог не возвращает сырой файл.
            turn.Args.Should().Contain("--strict-mcp-config").And.NotContain("--mcp-config");
            turn.McpServers.Should().BeNull();
        }
        else
        {
            turn.Args.Should().NotContain("--strict-mcp-config").And.Contain("--mcp-config");
            turn.McpServers!.Select(kv => kv.Key).Should().BeEquivalentTo("widgets", "wsp", "external-test");
        }
    }

    /// <summary>
    /// CP-MCP (пилотный профиль обычных чатов): два запуска при ОДНОЙ LightContext-сессии
    /// дают идентичные ServerKeys/shapes (часть «mcp=» сигнатуры) и тот же состав инструментов.
    /// Текст, фокус чата (материалы «в контекст чата») и глубина делегирования — свойства ХОДА:
    /// состав обязан от них не зависеть, иначе сигнатура мерцает между ходами и процесс
    /// перезапускает CLI со всеми серверами — ровно те грабли, ради которых этот сторож есть.
    /// Точный набор пилота (7 ключей) держит KeepMcpServersTests; здесь — стабильность
    /// внутри одной сессии на пилотском профиле.
    /// </summary>
    [Fact]
    public async Task ПилотныйПрофиль_ДваЗапускаОднойСессии_СоставИСигнатураОдинаковы()
    {
        var providers = PilotProviders();
        var persona = new ClaudeHomeServer.Models.Persona { Name = "Пилот", LightContext = true };

        // Фокус чата — живой, как на проде: между запусками его содержимое меняется,
        // состав инструментов обязан остаться прежним.
        var focus = new List<ClaudeHomeServer.Models.SessionContextEntry>();

        using var h = new HandsTurnHarness(false, providers: providers, persona: persona,
            tasksMcp: new TasksMcpContext("http://localhost:5999", () => "tok", ProjectId: "proj1", UseHttp: true),
            chatContext: () => focus, baseMcpJson: PilotBaseMcp);

        var first = await h.RunTurnAsync("первый ход, про задачи");
        first.McpServers.Should().NotBeNull("у пилотской сессии есть tasks — конфиг хода пишется");
        // Ключи конфига — перечисление пар JsonObject (тот же идиом, что в KeepMcpServersTests)
        var firstKeys = first.McpServers!.Select(kv => kv.Key).ToList();
        firstKeys.Should().Equal(new[] { "tasks" },
            "widgets не входит в пилот, а одноимённый внешний wsp не заменяет продуктовый");
        first.Args.Should().Contain("--strict-mcp-config");

        // Между запусками: другой текст, агентная глубина 1 (делегированный ход),
        // фокус пополнился материалом.
        focus = [new ClaudeHomeServer.Models.SessionContextEntry
        { Type = ClaudeHomeServer.Models.SessionContextTypes.File, Id = "docs/x.md", Title = "фокус" }];
        var second = await h.RunTurnAsync("второй ход, совсем другой текст", agentDepth: 1);

        second.McpServers!.Select(kv => kv.Key).Should().BeEquivalentTo(firstKeys,
            "текст, фокус и глубина делегирования — свойства хода: состав серверов инвариантен");
        second.Signature.Should().Be(first.Signature,
            "ServerKeys/shapes — часть сигнатуры запуска: в пределах одной сессии не мерцают");
    }

    /// <summary>
    /// Разметка фичи (режим «Исполнение фичи»): схема MCP tasks меняется БЕЗУСЛОВНО —
    /// новые параметры (featureId/role/stepRef/lane/reviewOf в tasks_create/update, verdict в
    /// verification) есть в tools/list всегда, не по флагу/персоне/ходу. Иначе сигнатура
    /// запуска мерцала бы между ходами. Сторож: (1) состав (имена) стабилен — новых
    /// инструментов нет, разметка — параметры существующих; (2) суммарная длина
    /// tool-level description укладывается в лимит стека MCP (~1950, CLI режет на ~2 КБ).
    /// </summary>
    [Fact]
    public void Фича_СхемаToolsList_СтабильнаИВПределахЛимита()
    {
        var project = ClaudeHomeServer.Services.Mcp.Http.TasksToolset.ProjectChatTools;
        var personal = ClaudeHomeServer.Services.Mcp.Http.TasksToolset.PersonalTools;

        // 15 инструментов, те же имена в проектном и личном контексте — новых нет
        // (tasks_start_feature — B1 разреза «Персоны заводят фичи сами»;
        // tasks_change_route — M4 разреза 6fa30f10, агентская смена маршрута по мандату)
        project.Should().HaveCount(15, "состав tools/list tasks стабилен: 15 инструментов");
        personal.Should().HaveCount(15);
        // Минор 4: порядок инструментов — часть отпечатка tools/list. BeEquivalentTo без
        // WithStrictOrdering прощал бы перестановку, и регресс порядка прошёл бы мимо.
        project.Select(t => t.Name).Should().BeEquivalentTo(personal.Select(t => t.Name),
            options => options.WithStrictOrdering(),
            "состав (имена) не зависит от контекста чата: проект/личные — один набор, в том же порядке");

        // Лимит стека MCP: суммарные tool-level description ≤ 1950 (CLI усекает на ~2 КБ)
        foreach (var (label, tools) in new[] { ("project", project), ("personal", personal) })
        {
            var total = tools.Sum(t => t.Description.Length);
            total.Should().BeLessOrEqualTo(1950,
                $"{label}: суммарные tool-level description ушли за лимит стека MCP");

            // Минор 1: per-tool лимит 1950 на СУММУ описаний ПАРАМЕТРОВ (properties.*.description)
            // одного инструмента — та же граница стека MCP, но на другом уровне схемы. Глобальная
            // сумма tool-level description (выше) её не покрывает: добавление параметров разъезжало
            // бы метрику молча, пока верхние описания оставались короткими.
            foreach (var tool in tools)
            {
                var propSum = SumPropertyDescriptions(tool);
                propSum.Should().BeLessOrEqualTo(1950,
                    $"{label}/{tool.Name}: сумма описаний параметров ушла за лимит стека MCP");
            }
        }
    }

    /// <summary>
    /// Состав инструментов вики в сервере заметок (S6c, ADR-035 §5): ровно четыре, имена и
    /// порядок — часть отпечатка tools/list. Ни одного инструмента принятия или отката пакета,
    /// повышения страницы, включения класса или смены политики: их нет ни у агента, ни у
    /// персоны, ни у исполнителя — сторож здесь. И состав не читает состояние вики: ToolsFor
    /// не спрашивает ни признак заведённости (_schema.md), ни лимит открытых пакетов, ни
    /// фич-флаг — не заведённая вики даёт отказ на вызове (тот же порядок, что у выключенного
    /// флага image-editor, mcp-servers.md «Инвариант: состав инструментов не зависит от хода»).
    /// </summary>
    [SkippableFact]
    public void СоставИнструментовВики_Постоянен_ИБезПринятияПакета()
    {
        var wiki = ClaudeHomeServer.Services.Mcp.Http.NotesToolset.WikiTools;
        var names = wiki.Select(t => t.Name).ToList();

        // Ровно четыре, в этом порядке: пятый инструмент (например wiki_accept) или
        // переименование краснеют здесь же.
        names.Should().Equal("wiki_ingest", "wiki_add_fact", "wiki_query", "wiki_status");

        // Ни одной операции человека или кода под любым из этих имён (ADR-035 §5 и §6).
        foreach (var forbidden in new[] { "accept", "retract", "revert", "adopt", "promote", "policy", "class" })
            names.Should().NotContain(n => n.Contains(forbidden, StringComparison.OrdinalIgnoreCase),
                $"«{forbidden}» — решение человека или политика Хранителя: инструмента для этого быть не должно");

        var path = FindSourceIn("ClaudeHomeServer.Notes", "Services", "Mcp", "NotesToolset.cs");
        Skip.If(path is null, "NotesToolset.cs не найден (сборка вне дерева репозитория)");
        var source = File.ReadAllText(path!).Replace("\r\n", "\n");
        var start = source.IndexOf("public IReadOnlyList<McpToolSchema> ToolsFor(", StringComparison.Ordinal);
        start.Should().BeGreaterThan(0, "ToolsFor сервера заметок обязан существовать");
        var end = source.IndexOf("\n    public async Task<McpToolCallResult> CallAsync", start, StringComparison.Ordinal);
        end.Should().BeGreaterThan(start, "за ToolsFor обязан идти CallAsync");
        var toolsFor = string.Join('\n', source[start..end].Split('\n')
            .Where(l => !l.TrimStart().StartsWith("//", StringComparison.Ordinal)));

        toolsFor.Should().Contain("WikiTools", "инструменты вики — часть постоянного состава сервера заметок");
        // Состояние вики и хода в составе не участвует: оно даёт отказ на вызове, а не мерцание
        // tools/list между ходами (перезапуск процесса CLI со всеми MCP-серверами).
        foreach (var forbidden in new[] { "IsInitialized", "CountOpen", "FeatureFlag", "_currentTurn", "GetActiveTurnDelegation" })
            toolsFor.Should().NotContain(forbidden,
                $"«{forbidden}» в теле ToolsFor: состояние вики или хода не меняет набор инструментов");

        // Лимит стека MCP на новые схемы — та же граница, что у Фича_СхемаToolsList_…:
        // суммарное tool-level description и сумма описаний параметров на инструмент.
        wiki.Sum(t => t.Description.Length).Should().BeLessOrEqualTo(1950,
            "суммарные tool-level description инструментов вики ушли за лимит стека MCP");
        foreach (var tool in wiki)
            SumPropertyDescriptions(tool).Should().BeLessOrEqualTo(1950,
                $"{tool.Name}: сумма описаний параметров ушла за лимит стека MCP");
    }

    // Минор 1: сумма длин description всех ПАРАМЕТРОВ (inputSchema.properties.*.description)
    // одного инструмента. Граница стека MCP (~1950) — на уровне параметра, а не только на
    // tool-level description; хелпер — единая точка, которую сверяют и основной тест, и провокация.
    private static int SumPropertyDescriptions(ClaudeHomeServer.Services.Mcp.Http.McpToolSchema tool)
    {
        var total = 0;
        if (tool.InputSchema["properties"] is JsonObject props)
        {
            foreach (var (name, node) in props)
            {
                if (node is JsonObject obj && obj["description"] is JsonValue v && v.TryGetValue<string>(out var desc))
                    total += desc.Length;
            }
        }
        return total;
    }

    // Провокация минора 1: хелпер обязан увидеть, что сумма описаний параметров одного
    // инструмента ушла за лимит. Синтетический инструмент с одним параметром, чьё описание
    // длиннее 1950: если хелпер не считает description, сумма 0 и проверка ложно-зелёная.
    [Fact]
    public void Минор1_СуммаОписанийПараметров_ПровокацияДлинноеОписание_Краснеет()
    {
        var schema = new JsonObject
        {
            ["type"] = "object",
            ["properties"] = new JsonObject
            {
                ["provoked"] = new JsonObject
                {
                    ["type"] = "string",
                    ["description"] = new string('x', 2000),
                },
            },
        };
        var tool = new ClaudeHomeServer.Services.Mcp.Http.McpToolSchema("provoked_tool", "короткое", schema);

        SumPropertyDescriptions(tool).Should().BeGreaterThan(1950,
            "описание единственного параметра длиннее лимита — хелпер обязан это увидеть");
    }
}
