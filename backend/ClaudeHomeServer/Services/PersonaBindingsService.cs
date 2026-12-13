using System.Collections.Concurrent;
using System.Text;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Spheres;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Files;
using ClaudeHomeServer.Services.Plugins;

namespace ClaudeHomeServer.Services;

// Откуда пришло решение по секции-надстройке персоны: выключена / дал пресет по роли /
// включена явно (Tool-привязка или Persona.Tools). Различать источник нужно там, где
// «по роли» уже́е, чем «попросили руками» — см. SectionOrigin.
public enum SectionSource { Off, Preset, Explicit }

// Привязки персон к источникам знаний и правилам (фича persona-bindings).
// На каждый ход персонной сессии строит блок для системного промпта:
// индекс «[тип] Когда: {условие} → {способ подгрузки}» + выжимки привязок режима
// «всегда» (Always). Плюс единая точка истины по Tool-рубильникам персоны
// (EffectiveToolEnabled: binding приоритетнее Persona.Tools) и валидация привязок.
public class PersonaBindingsService : IPersonaServerToolGate
{
    // Строк индекса в блоке — не больше (защита от раздувания промпта)
    public const int IndexLimit = 12;
    // Always-выжимок на ход — не больше
    public const int AlwaysLimit = 3;

    // Каталог ключей Tool-привязок: возможности персоны + секции workspace + рубильники
    // MCP-серверов (ServerKeys — их Persona.Tools никогда не знал, см. ServerToolEnabled).
    public static readonly IReadOnlyDictionary<string, (string Label, string Hint)> ToolCatalog =
        new Dictionary<string, (string, string)>(StringComparer.OrdinalIgnoreCase)
        {
            ["tasks"] = ("Задачи", "Система задач (mcp__tasks__*): списки дел, напоминания, доска"),
            ["notes"] = ("Заметки", "База знаний заметок (mcp__notes__*): markdown-vault со связями"),
            ["web"] = ("Веб-поиск", "Встроенные WebSearch/WebFetch — поиск и чтение страниц в интернете"),
            ["personas"] = ("Персоны", "Раздел персон (mcp__personas__*): CRUD и @упоминания"),
            ["consultants"] = ("Консультации персон", "Персоны-консультанты: сабагенты .md (Task по handle), их память mcp__pmem_* и persona_ask"),
            ["codegraph"] = ("Граф кода", "Граф кода проекта (mcp__codegraph__*) и его выжимка в промпте"),
            ["architecture"] = ("Архитектура", "C4-модель архитектуры проекта (mcp__architecture__arch_*): чтение и правка элементов и связей. Нужен включённый раздел «Архитектура»"),
            ["notifications"] = ("Уведомления", "Уведомления пользователя (mcp__notifications__*): создать, отметить прочитанным. По умолчанию — только у персон с модулем автоматизации (остальным включается этой привязкой)"),
            ["widgets"] = ("Виджеты", "Интерактивные HTML-виджеты в ленте чата (mcp__widgets__widget_show)"),
            ["projects"] = ("Проекты", "Секция projects workspace: список и карточки проектов владельца"),
            ["chats"] = ("Чаты", "Секция chats workspace: история и отправка сообщений в другие чаты"),
            ["files"] = ("Файлы проектов", "Секция files workspace: чтение/правка файлов любого проекта"),
            ["knowledge"] = ("Базы знаний", "Секция knowledge workspace: семантический поиск по базам проектов"),
            ["destructive"] = ("Удаление (опасно)", "Секция destructive workspace: безвозвратное удаление файлов проектов и чатов (files_delete/chats_delete) — только по явной просьбе пользователя"),
            ["git"] = ("История проектов", "История изменений проекта: кто, когда и что менял, просмотр diff. Роли-пресеты (исполнитель, ревьюер, тестировщик) получают только чтение; эта привязка добавляет сверх него сохранение версий (индексация и коммиты)"),
            ["kb"] = ("Личные базы знаний", "Личные базы знаний: управление документами, которые ваша персона может искать при ответах (загрузка, поиск, удаление документов). По умолчанию — только у библиотекаря"),
            ["notes-annotations"] = ("Комментарии к документам и редкие операции заметок", "Комментарии к markdown-документам (обсуждение по фрагментам, треды, статусы) плюс редкие операции заметок: дневник, граф связей, обратные ссылки, удаление. По умолчанию выключено — заметки остаются в ядре (создать, прочитать, найти, изменить, переместить)"),
            ["personas-manage"] = ("Создание и редактирование персон", "Создание и редактирование персон: полный контроль над командой — их описаниями, знаниями, внешностью и правилами"),
            ["personas-automation"] = ("Автоматизация персон", "Автоматизация персон: настройка триггеров (по времени, событиям, упоминаниям), при которых персона автоматически пишет в нужный чат"),
            ["browser"] = ("Браузер", "Управление браузером (плагин playwright): открыть страницу, кликнуть, заполнить форму, снять скриншот — ручная проверка интерфейса"),
        };

    // Ключ Tool-привязки на сервер личного реестра владельца: «mcp:<ключ сервера>».
    // Префикс отделяет их от статического ToolCatalog — иначе чужой сервер с ключом
    // «git» или «tasks» столкнулся бы с ключом каталога.
    public static bool IsMcpKey(string? key) =>
        key is not null && key.StartsWith(Mcp.McpRegistry.ToolKeyPrefix, StringComparison.OrdinalIgnoreCase);

    // Ключ сервера из ключа привязки («mcp:context7» → «context7»)
    public static string McpServerKeyOf(string key) =>
        key[Mcp.McpRegistry.ToolKeyPrefix.Length..].Trim().ToLowerInvariant();

    // Каталог Tool-ключей для пикера и промпта подбора: статический ToolCatalog плюс
    // серверы личного реестра владельца. Сам ToolCatalog остаётся неизменным — он
    // статический и общий, а реестр у каждого владельца свой.
    public IReadOnlyDictionary<string, (string Label, string Hint)> ToolCatalogFor(string? ownerId)
    {
        if (ownerId is null || _mcpRegistry is null) return ToolCatalog;
        var records = _mcpRegistry.GetByOwner(ownerId);
        if (records.Count == 0) return ToolCatalog;

        var catalog = new Dictionary<string, (string, string)>(ToolCatalog, StringComparer.OrdinalIgnoreCase);
        foreach (var record in records.OrderBy(r => r.Key, StringComparer.Ordinal))
        {
            var description = string.IsNullOrWhiteSpace(record.Description) ? "" : record.Description!.Trim() + ". ";
            // Текст подсказки читает промпт подбора привязок — он отражает allow-семантику:
            // сервер по умолчанию выключен, привязка ВКЛЮЧАЕТ его персоне.
            var hint = "По умолчанию выключен; привязка ВКЛЮЧАЕТ этот сервер персоне " +
                  "(он доезжает и в проектные чаты по выдаче проекта, и в чаты персоны). " +
                  "Условие применения не учитывается: состав инструментов хода не смеет " +
                  "зависеть от текста запроса";
            catalog[Mcp.McpRegistry.ToolKeyPrefix + record.Key] = (
                string.IsNullOrWhiteSpace(record.Label) ? record.Key : record.Label,
                $"Свой MCP-сервер «{record.Key}» из личного реестра. {description}" + hint);
        }
        return catalog;
    }

    // Ключи-рубильники MCP-серверов: гейтятся ТОЛЬКО Tool-привязкой (ServerToolEnabled).
    // Фолбэка на Persona.Tools у них нет — см. там же почему. Исключение — notifications:
    // у него сверх Off-привязки есть дефолт по роли (NotificationsEnabled), и решение
    // по серверу принимает он, а не голый ServerToolEnabled.
    public static readonly IReadOnlySet<string> ServerKeys =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            { "personas", "consultants", "codegraph", "notifications", "widgets", "architecture" };

    // Ключи секций-надстроек, дефолт которых задаёт пресет по Persona.Specialty
    // (SpecialtySections). Решение — SectionEnabled.
    public static readonly IReadOnlySet<string> PresetKeys =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            { "git", "kb", "personas-manage", "personas-automation", "notes-annotations", "browser" };

    // Секции workspace-сервера, которые показываются в каталоге Tool-привязок.
    // Дефолт каждой берётся из BuildWorkspaceContext (без Tool-привязки на сам ключ).
    private static readonly IReadOnlySet<string> WorkspaceSectionKeys =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            { "projects", "chats", "files", "knowledge", "destructive" };

    private readonly PersonaManager _personas;
    private readonly ProjectManager _projects;
    private readonly WorkspaceKnowledgeStore _wkStore;
    private readonly INoteAccessor? _notes;
    private readonly INoteSemanticIndex? _notesKb;
    private readonly KnowledgeService _knowledge;
    private readonly SkillsService _skills;
    private readonly UserStore _users;
    private readonly Mcp.McpRegistry? _mcpRegistry;
    private readonly IConfiguration _config;
    private readonly ILogger<PersonaBindingsService> _log;
    // Шов «навык плагина существует» (QA-фикс L3): проверка Skill-привязки plugin:{id}/{skill}
    // при СОЗДАНИИ. Опциональная зависимость: подсистема Plugins выключена → null (Main
    // отвечает «Подсистема плагинов выключена», не 500). Реализация — в вертикали Plugins.
    private readonly IPluginSkillResolver? _pluginSkillResolver;
    // A2 (разрез §2 «Типовые умения»): Skill-умения специальности наследуются в рантайме —
    // эффективный список читает тот же профиль, что MaterializeDefaultBindingsAsync читал для
    // копирования (SpecialtySettingsStore.EffectiveDefaultBindings). Опционально (в тестах
    // не передаётся): без стора унаследованных умений нет, эффективный список = свои привязки.
    private readonly Llm.SpecialtySettingsStore? _specialtySettings;

    // Реестр специальностей-данных (B1a2): для ключа поведение (секции-надстройки, права)
    // берётся у Base записи. null (тесты без реестра) — только встроенная специальность.
    private readonly ISpecialtyRegistry? _specialtyRegistry;

    // Кэш имён Dify-датасетов (id → отображаемое имя без префикса владельца).
    private readonly ISphereDirectory? _spheres;

    // Наполняется при листинге целей-знаний, чтобы синхронный BuildTargetLabel мог
    // показать понятное имя базы, а не сырой id (иначе — фолбэк на id).
    private readonly ConcurrentDictionary<string, string> _datasetLabelCache = new();

    public PersonaBindingsService(PersonaManager personas, ProjectManager projects,
        WorkspaceKnowledgeStore wkStore,
        KnowledgeService knowledge, SkillsService skills,
        UserStore users, IConfiguration config, ILogger<PersonaBindingsService> log,
        // Опционально (в тестах не передаётся): личный реестр MCP-серверов владельца —
        // его записи попадают в каталог Tool-ключей как «mcp:<ключ>». Без него каталог
        // остаётся статическим, а mcp-привязки не проходят валидацию
        Mcp.McpRegistry? mcpRegistry = null, INoteAccessor? notes = null,
        // Подсистема Notes отключаемая (Subsystems:Notes:Enabled=false) — null, если она
        // выключена. Датасет заметок пропадает из каталога целей знаний, а recall по
        // заметочным привязкам тихо возвращает пусто (ExtractNotesAsync).
        INoteSemanticIndex? notesKb = null,
        // Зона персоны сферы; без справочника (юнит-тесты) сфер нет
        ISphereDirectory? spheres = null,
        // Шов «навык плагина существует» (QA-фикс L3): опциональная зависимость —
        // подсистема Plugins выключена (Subsystems:plugins:Enabled=false) → null.
        IPluginSkillResolver? pluginSkillResolver = null,
        // A2: настройки специальностей (Services.Llm, DI регистрирует её всегда) — источник
        // Skill-умений для наследования. null (юнит-тесты без стора) — унаследованных нет.
        Llm.SpecialtySettingsStore? specialtySettings = null,
        // B1a2: реестр специальностей-данных — поведение ключа берётся у Base записи.
        ISpecialtyRegistry? specialtyRegistry = null)
    {
        _spheres = spheres;
        _personas = personas;
        _projects = projects;
        _wkStore = wkStore;
        _notes = notes;
        _notesKb = notesKb;
        _knowledge = knowledge;
        _skills = skills;
        _users = users;
        _mcpRegistry = mcpRegistry;
        _config = config;
        _log = log;
        _pluginSkillResolver = pluginSkillResolver;
        _specialtySettings = specialtySettings;
        _specialtyRegistry = specialtyRegistry;
    }

    // Поведение персоны (база специальности): у ключа реестра — Base записи, иначе —
    // встроенная специальность. Неизвестный ключ остаётся None (fail-closed).
    private PersonaSpecialty BehaviourOf(Persona persona) =>
        !string.IsNullOrWhiteSpace(persona.SpecialtyKey)
        && _specialtyRegistry?.TryGetByKey(persona.SpecialtyKey, out var definition) == true
            ? definition.Base
            : persona.Specialty;

    // --- Tool-рубильники ---

    // Эффективная возможность персоны: Tool-привязка приоритетнее старого Persona.Tools —
    // Mode != Off включает, Off выключает; без привязки — прежняя семантика
    // (null-список = без ограничений).
    public bool EffectiveToolEnabled(string? ownerId, Persona? persona, string key)
    {
        if (persona is null) return true;
        var binding = FindToolBinding(persona, key);
        if (binding is not null) return binding.Mode != PersonaBindingMode.Off;
        return persona.Tools is null || persona.Tools.Contains(key, StringComparer.OrdinalIgnoreCase);
    }

    // Рубильник MCP-сервера персоны (ServerKeys: personas/consultants/codegraph/notifications/
    // widgets). Отличие от EffectiveToolEnabled — НЕТ фолбэка на Persona.Tools: этих ключей
    // старый список возможностей не знал вовсе, и персона с суженным Tools (напр. ["tasks"])
    // разом лишилась бы серверов, которые сегодня получает безусловно. Выключает только явная
    // Off-привязка (type: tool, target: <ключ>) — дефолт «всё включено» остаётся байт-в-байт.
    // Решение зависит ТОЛЬКО от персоны, поэтому детерминировано на сессию (состав tools/list
    // не смеет мерцать между ходами); правка персоны инвалидирует адаптер — InvalidatePersonaSessions.
    //
    // Этап 5, шаг 6: имплементирует Core-шов `IPersonaServerToolGate` — узкая часть
    // контракта (только ServerToolEnabled), нужная контрибьюторам секций промпта из чужих
    // вертикалей (CodeGraph → codegraph). Остальные методы класса остаются доступны по
    // прямому типу в root Services.
    public bool ServerToolEnabled(string? ownerId, Persona? persona, string key)
    {
        if (persona is null) return true;
        return FindToolBinding(persona, key) is not { Mode: PersonaBindingMode.Off };
    }

    bool IPersonaServerToolGate.IsServerToolEnabled(string? ownerId, Persona? persona, string toolKey)
        => ServerToolEnabled(ownerId, persona, toolKey);

    // Активна ли Tool-привязка ключа у персоны (Mode != Off) — явный opt-in, в отличие от
    // ServerToolEnabled (deny-only, дефолт «включено» для чатов). Этим флагом файловый
    // сабагент персоны решает, получать ли инструменты графа кода: его allow-list
    // deny-by-default, а сервер графа ездит в конфиг хода только проектных сессий —
    // дефолт «всем» клал бы мёртвые ссылки mcp__codegraph__* в файлы всех персон подряд.
    // Условие совпадает с источником строки-подсказки BuildSubagentIndex («применяй
    // инструменты Граф кода» — тоже активная привязка), поэтому подсказка и выданные
    // инструменты не расходятся.
    public bool ToolBindingActive(Persona? persona, string key) =>
        persona is not null && FindToolBinding(persona, key) is { Mode: not PersonaBindingMode.Off };

    // Выдан ли персоне сервер личного реестра по allow-модели (флаг mcp-allowlist):
    // выдаёт только явная привязка Mode != Off на ключ каталога «mcp:<ключ>»; отсутствие
    // привязки и режим Off — не выдан. Чат без персоны — не выдан. Инверсия касется ТОЛЬКО
    // mcp-ключей: ServerToolEnabled и его deny-семантика для встроенных серверов (ServerKeys)
    // не меняются. Решение зависит ТОЛЬКО от персоны → детерминировано на сессию
    // (состав tools/list не мерцает между ходами). key — полный ключ с префиксом «mcp:».
    public bool McpServerGranted(Persona? persona, string key) =>
        persona is not null && FindToolBinding(persona, key) is { Mode: not PersonaBindingMode.Off };

    // Секция-надстройка под пресетом (PresetKeys: git/kb/personas-manage/personas-automation/
    // notes-annotations).
    // Эти инструменты раньше ехали пакетом со своей базовой секцией (git с files,
    // knowledge_bases с knowledge, manage/automation — со всем сервером персон) и стоили
    // контекста всем персонам подряд. Теперь дефолт задаёт роль, а не пакет.
    // Порядок решения: явная Tool-привязка → явный список Persona.Tools → пресет по specialty.
    // Ни один шаг не расширяет прав против прежнего поведения: суженный Persona.Tools
    // остаётся белым списком, а пресет говорит только там, где список = null («без ограничений»).
    // Не персонная сессия (persona == null) пресетов не знает вовсе — обычный чат получает всё,
    // как раньше. Решение зависит ТОЛЬКО от персоны → детерминировано на сессию (состав
    // tools/list не смеет мерцать между ходами).
    public bool SectionEnabled(string? ownerId, Persona? persona, string key) =>
        SectionOrigin(ownerId, persona, key) != SectionSource.Off;

    // Откуда взялось решение по секции-надстройке. Нужно там, где «дал пресет по роли» и
    // «включили руками» — не одно и то же: секция git по пресету идёт только на чтение
    // (status/diff/log), а запись истории (git_stage/git_commit) добавляет лишь явное
    // включение ключа. Данные использования: коммитят исполнители через Bash, а wsp-git
    // для ролей ReadOnly — единственный канал ЧТЕНИЯ диффа, ради него пресет и существует.
    public SectionSource SectionOrigin(string? ownerId, Persona? persona, string key)
    {
        // Обычный чат (не персонный) пресетов не знает и получает всё — как раньше
        if (persona is null) return SectionSource.Explicit;
        if (FindToolBinding(persona, key) is { } binding)
            return binding.Mode == PersonaBindingMode.Off ? SectionSource.Off : SectionSource.Explicit;
        // Фолбэк на Persona.Tools — только если список реально знает ключи-надстройки: старые
        // списки состояли из tasks/notes/web и о них не подозревали, а трактовать их как белый
        // список для новых ключей = навсегда убить пресет у всякой персоны с суженным Tools.
        if (persona.Tools is { } tools && tools.Any(t => PresetKeys.Contains(t)))
            return tools.Contains(key, StringComparer.OrdinalIgnoreCase)
                ? SectionSource.Explicit : SectionSource.Off;
        return SpecialtySections(BehaviourOf(persona)).Contains(key)
            ? SectionSource.Preset : SectionSource.Off;
    }

    // Доступен ли персоне ключ инструментов — каким бы способом он ни гейтился. Нужно там,
    // где ключ приходит строкой снаружи (подбор персоны под действие AI-хаба) и вызывающий
    // не обязан знать, рубильник это сервера, секция-надстройка под пресетом или обычная
    // возможность. Персона без ключа не должна выигрывать подбор: инструмента у неё не будет.
    public bool ToolKeyAvailable(string? ownerId, Persona? persona, string key) =>
        ServerKeys.Contains(key) ? ServerToolEnabled(ownerId, persona, key)
        : PresetKeys.Contains(key) ? SectionEnabled(ownerId, persona, key)
        : EffectiveToolEnabled(ownerId, persona, key);

    // Сервер уведомлений: за 14 дней наблюдений его звали единицы ходов, а инструменты висели
    // у всех персон подряд. Дефолт сузили до тех, кому уведомления нужны по роли — персон
    // с модулем автоматизации (они настраивают проактивность и сами шлют человеку карточки);
    // остальным включается явной привязкой tool:notifications. Обычный чат получает сервер
    // как раньше. Решение зависит ТОЛЬКО от персоны → детерминировано на сессию.
    public bool NotificationsEnabled(string? ownerId, Persona? persona)
    {
        if (persona is null) return true;
        if (FindToolBinding(persona, "notifications") is { } binding)
            return binding.Mode != PersonaBindingMode.Off;
        // Персона, чей список возможностей явно называет уведомления, получает их и без привязки
        if (persona.Tools is { } tools && tools.Contains("notifications", StringComparer.OrdinalIgnoreCase))
            return true;
        return SectionEnabled(ownerId, persona, "personas-automation");
    }

    // Дефолтное состояние Tool-ключа для пикера привязок персоны.
    // БЕЗ учёта Tool-привязки на сам этот ключ; привязки других ключей учитываются,
    // если они участвуют в правиле (например, personas-automation для notifications).
    // origin: "settings" — Persona.Tools, "role" — пресет по Specialty, null — системный дефолт.
    public (bool Enabled, string? Origin) GetToolDefaultState(string? ownerId, Persona persona, string key)
    {
        // Уведомления: специальное правило — по роли автоматизации или явному Tools.
        // notifications входит в ServerKeys, поэтому эта ветка должна быть ПЕРВОЙ.
        if (string.Equals(key, "notifications", StringComparison.OrdinalIgnoreCase))
        {
            if (persona.Tools is { } tools && tools.Contains("notifications", StringComparer.OrdinalIgnoreCase))
                return (true, "settings");
            return SectionEnabled(ownerId, persona, "personas-automation")
                ? (true, "role")
                : (false, null);
        }

        // Серверы личного реестра: allow-семантика — «по умолчанию выключен», привязка
        // ВКЛЮЧАЕТ сервер персоне (McpServerGranted в резолвере доставки).
        if (IsMcpKey(key))
            return (false, null);

        // MCP-серверы-рубильники: дефолт всегда включён (выключить можно только Off-привязкой)
        if (ServerKeys.Contains(key))
            return (true, null);

        // Секции-надстройки с дефолтом по пресету
        if (PresetKeys.Contains(key))
            return PresetDefaultState(persona, key);

        // Секции workspace: дефолт как в BuildWorkspaceContext, origin всегда null
        if (WorkspaceSectionKeys.Contains(key))
            return (WorkspaceSectionDefault(ownerId, persona, key), null);

        // Оставшиеся ключи — ядро (tasks/notes/web и пр.): семантика EffectiveToolEnabled
        if (persona.Tools is { } coreTools)
            return (coreTools.Contains(key, StringComparer.OrdinalIgnoreCase), "settings");
        return (true, null);
    }

    private (bool Enabled, string? Origin) PresetDefaultState(Persona persona, string key)
    {
        if (persona.Tools is { } tools && tools.Any(t => PresetKeys.Contains(t)))
            return (tools.Contains(key, StringComparer.OrdinalIgnoreCase), "settings");
        return SpecialtySections(BehaviourOf(persona)).Contains(key)
            ? (true, "role")
            : (false, null);
    }

    private bool WorkspaceSectionDefault(string? ownerId, Persona persona, string key)
    {
        var effectiveOwnerId = ownerId ?? persona.OwnerId;
        if (string.Equals(key, "chats", StringComparison.OrdinalIgnoreCase))
        {
            if (persona.Tools is null || persona.Tools.Contains("chats", StringComparer.OrdinalIgnoreCase))
                return true;
            return BuildChatScopes(effectiveOwnerId, persona) is { Count: > 0 };
        }

        if (string.Equals(key, "destructive", StringComparison.OrdinalIgnoreCase))
        {
            if (persona.Access == PersonaAccess.ReadOnly) return false;
            return persona.Tools is null || persona.Tools.Contains(key, StringComparer.OrdinalIgnoreCase);
        }

        // projects, files, knowledge
        return persona.Tools is null || persona.Tools.Contains(key, StringComparer.OrdinalIgnoreCase);
    }

    // Пресет секций по специализации персоны: кому какие надстройки нужны по роли.
    // История и диффы проекта — тем, кто работает с кодом: исполнителю (правит), ревьюеру
    // и тестировщику (читают изменения; у них ещё и Access=ReadOnly отбирает Bash, так что
    // wsp-git — единственный оставшийся канал к git). Библиотекарю — базы знаний владельца,
    // координатору и секретарю — управление командой и её проактивностью. Остальным — ядро.
    // Браузер (плагин playwright) — только тестировщику: ручная проверка UI это его работа,
    // остальным 24 browser_*-инструмента лишь занимают место в контексте.
    // Секции chats тут намеренно нет: в ней живёт chats_report_up — канал отчёта исполнителя
    // вверх по делегированию, выключать его по умолчанию у исполнителей нельзя.
    // behaviour — БАЗА специальности (для ключа реестра вызывающий резолвит Base записи),
    // а не persona.Specialty: иначе ключ остался бы без ревьюерской git-секции.
    public static IReadOnlySet<string> SpecialtySections(PersonaSpecialty behaviour)
    {
        // Семейство исполнителя (универсальный/бэкенд/фронтенд) работает с кодом — git-секция,
        // как у универсального исполнителя и ревьюера
        if (SpecialtyCatalog.IsExecutorKind(behaviour)) return GitSections;
        return behaviour switch
        {
            PersonaSpecialty.Tester => TesterSections,
            PersonaSpecialty.Reviewer => GitSections,
            PersonaSpecialty.Librarian => LibrarianSections,
            PersonaSpecialty.Coordinator or PersonaSpecialty.Secretary => CoordinatorSections,
            _ => CoreSections,
        };
    }

    private static readonly IReadOnlySet<string> CoreSections =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private static readonly IReadOnlySet<string> GitSections =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "git" };
    private static readonly IReadOnlySet<string> TesterSections =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "git", "browser" };
    private static readonly IReadOnlySet<string> LibrarianSections =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "kb" };
    private static readonly IReadOnlySet<string> CoordinatorSections =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "personas-manage", "personas-automation" };

    // Последняя Tool-привязка персоны по ключу (последняя побеждает — как в UI списка привязок)
    private static PersonaBinding? FindToolBinding(Persona persona, string key) =>
        persona.Bindings?.LastOrDefault(b => b.Type == PersonaBindingType.Tool
            && string.Equals(b.Target, key, StringComparison.OrdinalIgnoreCase));

    // Подмести привязки «mcp:<ключ>» у всех персон владельца — вызывается при удалении
    // сервера из реестра. Без этого протухший ключ оставался бы в персоне и валил
    // СЛЕДУЮЩУЮ полную замену привязок (bindings_set) целиком, а не одной строкой.
    // UpdateBindings поднимает OnPersonaChanged → SessionManager инвалидирует сессии персоны.
    // Возвращает число тронутых персон.
    public int PurgeMcpBindings(string ownerId, string serverKey)
    {
        var key = Mcp.McpRegistry.ToolKeyPrefix + serverKey.Trim().ToLowerInvariant();
        var touched = 0;
        foreach (var persona in _personas.GetByOwner(ownerId))
        {
            if (persona.Bindings is not { Count: > 0 } bindings) continue;
            var kept = bindings.Where(b => b.Type != PersonaBindingType.Tool
                || !string.Equals(b.Target, key, StringComparison.OrdinalIgnoreCase)).ToList();
            if (kept.Count == bindings.Count) continue;
            _personas.UpdateBindings(persona.Id, ownerId, kept);
            touched++;
        }
        if (touched > 0)
            _log.LogInformation("Привязки на удалённый MCP-сервер «{Key}» убраны у {Count} персон", serverKey, touched);
        return touched;
    }

    // Подвести Skill-привязки «plugin:{pluginId}/…» у всех персон владельца — вызывается
    // каскадом удаления установки плагина (IPluginInstallCascade → IPersonaPluginBindingPurger,
    // QA-фикс L3). Без этого мёртвая привязка (плагин удалён, а навык из его пакета) оставалась
    // бы в персоне: READ-путь её тихо пропускал, но список привязок нес бы запись «в пустоту».
    // UpdateBindings поднимает OnPersonaChanged → SessionManager инвалидирует сессии персоны.
    // Возвращает число тронутых персон (0 — некого чистить).
    public int PurgePluginSkillBindings(string ownerId, string pluginId)
    {
        var prefix = PluginSkillTarget.Prefix + pluginId + "/";
        var touched = 0;
        foreach (var persona in _personas.GetByOwner(ownerId))
        {
            if (persona.Bindings is not { Count: > 0 } bindings) continue;
            var kept = bindings.Where(b => b.Type != PersonaBindingType.Skill
                || !b.Target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)).ToList();
            if (kept.Count == bindings.Count) continue;
            _personas.UpdateBindings(persona.Id, ownerId, kept);
            touched++;
        }
        if (touched > 0)
            _log.LogInformation("Skill-привязки на удалённый плагин «{Id}» убраны у {Count} персон", pluginId, touched);
        return touched;
    }

    // --- Сужение зоны workspace ---

    // Проекты из Project/ProjectPath-привязок (Mode != Off) — для сужения AllowedProjectIds
    // workspace-сервера. null — таких привязок нет: поведение как раньше
    // (все проекты владельца), сужаем ТОЛЬКО при наличии привязок.
    // AllProjectsAccess — явный «пол»: разрывает сужение вовсе, даже если Project-привязки
    // есть (они остаются подсказкой «когда каким пользоваться», зону не сужают).
    public IReadOnlyList<string>? BuildFileScopes(string ownerId, Persona? persona)
    {
        if (persona is null || persona.AllProjectsAccess || persona.Bindings is null)
            return null;
        var ids = persona.Bindings
            .Where(b => b.Mode != PersonaBindingMode.Off
                && b.Type is PersonaBindingType.Project or PersonaBindingType.ProjectPath
                && !string.IsNullOrWhiteSpace(b.Target))
            .Select(b => b.Target)
            .Distinct()
            .ToList();
        return ids.Count == 0 ? null : ids;
    }

    // Проекты из ProjectPersonas-привязок (Mode != Off) — для сужения AllowedProjectIds
    // workspace-сервера в части чатов. Аналог BuildFileScopes, но для ProjectPersonas:
    // персона с такой привязкой попадает в ограниченную зону проектов, куда может писать
    // через chats_send (а не получает доступ ко всем проектам владельца).
    // null — таких привязок нет: зона не сужается (поведение как раньше).
    public IReadOnlyList<string>? BuildChatScopes(string ownerId, Persona? persona)
    {
        if (persona?.Bindings is null) return null;
        var ids = persona.Bindings
            .Where(b => b.Mode != PersonaBindingMode.Off
                && b.Type == PersonaBindingType.ProjectPersonas
                && !string.IsNullOrWhiteSpace(b.Target))
            .Select(b => b.Target)
            .Distinct()
            .ToList();
        return ids.Count == 0 ? null : ids;
    }

    // Решение «монтировать ли секцию chats workspace»: явный Tool-ключ chats (или старая
    // семантика Persona.Tools) ИЛИ неявный opt-in через ProjectPersonas-привязки — персона,
    // допущенная к чужому проекту, может писать в его чаты. Единая точка правды: решение
    // обязано быть детерминированным (одинаковым на всех ходах персоны), иначе набор
    // chats-инструментов «мерцает» и claude переподключает wsp-сервер между ходами.
    public bool ChatsSectionEnabled(string ownerId, Persona? persona) =>
        EffectiveToolEnabled(ownerId, persona, "chats")
        || BuildChatScopes(ownerId, persona) is { Count: > 0 };

    // Кросс-проектные привязки ProjectPersonas (Mode != Off) — (ProjectId, PersonaId?):
    // PersonaId == null → вся команда проекта (текущие + будущие Project-персоны), иначе —
    // сужение до одной персоны. Используется для примешивания персон другого проекта в
    // @упоминания/persona_ask (SessionManager.ResolveOtherPersonas) — не сужает файлы/задачи.
    public IReadOnlyList<(string ProjectId, string? PersonaId)> BuildExternalPersonaScopes(
        string ownerId, Persona? persona)
    {
        if (persona?.Bindings is null) return [];
        return persona.Bindings
            .Where(b => b.Mode != PersonaBindingMode.Off && b.Type == PersonaBindingType.ProjectPersonas
                && !string.IsNullOrWhiteSpace(b.Target))
            .Select(b => (b.Target, string.IsNullOrWhiteSpace(b.Path) ? null : b.Path))
            .Distinct()
            .ToList();
    }

    // Кросс-проектные привязки ProjectTasks (Mode != Off) — (ProjectId, ReadOnly), по проекту
    // сгруппированные (несколько привязок на один проект — конфликт полного/readonly решается
    // консервативно: любая readonly-привязка делает доступ к проекту readonly). Используется
    // MCP tasks-server (env TASKS_EXTRA_PROJECT_IDS[_READONLY]) — доступ к задачам ЧУЖОГО проекта.
    public IReadOnlyList<(string ProjectId, bool ReadOnly)> BuildExternalTaskScopes(
        string ownerId, Persona? persona)
    {
        if (persona is null) return [];
        var scopes = (persona.Bindings ?? [])
            .Where(b => b.Mode != PersonaBindingMode.Off && b.Type == PersonaBindingType.ProjectTasks
                && !string.IsNullOrWhiteSpace(b.Target))
            .GroupBy(b => b.Target)
            .Select(g => (ProjectId: g.Key,
                ReadOnly: g.Any(b => string.Equals(b.Path, "readonly", StringComparison.OrdinalIgnoreCase))))
            .ToList();
        // Персона сферы: синтетические полные скоупы по проектам сферы (на каждый вызов, в стор
        // привязок не пишутся) — выход проекта из сферы снимает доступ со следующего вызова
        if (BuildZoneScopes(persona) is { } zone)
        {
            scopes.RemoveAll(s => zone.Contains(s.ProjectId));
            scopes.AddRange(zone.Select(id => (id, false)));
        }
        return scopes;
    }

    // Проекты зоны персоны сферы (на текущий момент); null — не персона сферы. Пустой список —
    // зона пуста (флаг выключен, сфера удалена): fail-closed, а не «без сужения».
    public IReadOnlyList<string>? BuildZoneScopes(Persona? persona)
    {
        if (persona is null || !PersonaZone.IsSpherePersona(persona)) return null;
        return _spheres is null ? [] : PersonaZone.ProjectIds(persona, _spheres) ?? [];
    }

    // Датасеты из Knowledge-привязок (Mode != Off) — симметричный хелпер для сужения знаний
    public IReadOnlyList<string>? BuildKnowledgeDatasetIds(string ownerId, Persona? persona)
    {
        if (persona?.Bindings is null)
            return null;
        var ids = persona.Bindings
            .Where(b => b.Mode != PersonaBindingMode.Off
                && b.Type == PersonaBindingType.Knowledge
                && !string.IsNullOrWhiteSpace(b.Target))
            .Select(b => b.Target)
            .Distinct()
            .ToList();
        return ids.Count == 0 ? null : ids;
    }

    // --- Дефолтные привязки проектной персоны ---

    // Досеять проектной персоне дефолтные привязки к данным её проекта: файлы, заметки и
    // (если у проекта есть Dify-датасет) база знаний. Так проектная персона сразу получает
    // доступ к своему проекту «в умениях» — привязки видны и выключаемы во вкладке «Знания».
    // Идемпотентно: существующие привязки того же типа+цели не дублируются, вручную заданные
    // и авто-подобранные не трогаются. ownerId — явно, чтобы метод годился и для фоновой
    // миграции (без HttpContext). Режим Auto: источник в индексе промпта, без выжимки каждый
    // ход. Глобальных персон не касается. Возвращает обновлённую персону (или ту же, если
    // добавлять нечего).
    public Persona SeedProjectDefaults(string ownerId, Persona persona)
    {
        var bindings = new List<PersonaBinding>(persona.Bindings ?? []);
        return CollectProjectDefaults(persona, ownerId, bindings).Added
            ? _personas.UpdateBindings(persona.Id, ownerId, bindings)
            : persona;
    }

    // Собрать недостающие дефолтные привязки проектной персоны к данным её проекта в переданный
    // список (без сохранения) — чтобы вызывающий слил их с другими привязками в одну запись.
    // Глобальных персон не касается. Идемпотентно: существующие привязки того же типа+цели
    // не дублируются. Возвращает дополненный список и признак, было ли добавлено что-то.
    private (List<PersonaBinding> Bindings, bool Added) CollectProjectDefaults(
        Persona persona, string ownerId, List<PersonaBinding> bindings)
    {
        if (PersonaZone.OwnProjectId(persona) is not { } ownProjectId)
            return (bindings, false);
        var project = _projects.GetById(ownProjectId);
        if (project is null || project.OwnerId != ownerId) return (bindings, false);

        bool Missing(PersonaBindingType type, string target) =>
            !bindings.Any(b => b.Type == type
                && string.Equals(b.Target, target, StringComparison.OrdinalIgnoreCase));

        var added = false;
        // Файлы проекта
        if (Missing(PersonaBindingType.Project, ownProjectId))
        {
            bindings.Add(new PersonaBinding { Type = PersonaBindingType.Project, Target = ownProjectId });
            added = true;
        }
        // Заметки проекта (ключ источника заметок = projectId)
        if (Missing(PersonaBindingType.Notes, ownProjectId))
        {
            bindings.Add(new PersonaBinding { Type = PersonaBindingType.Notes, Target = ownProjectId });
            added = true;
        }
        // База знаний проекта — только если у проекта есть свой Dify-датасет
        var dataset = KnownDatasets(ownerId).FirstOrDefault(d => d.ProjectId == ownProjectId);
        if (dataset.Id is not null && Missing(PersonaBindingType.Knowledge, dataset.Id))
        {
            bindings.Add(new PersonaBinding { Type = PersonaBindingType.Knowledge, Target = dataset.Id });
            added = true;
        }
        return (bindings, added);
    }

    // --- Профиль дефолт-персоны (онбординг) ---

    // Досев профиля дефолт-персоны по итогам онбординга:
    // Specialty=Coordinator, Access=Full, Tool-привязки personas-manage/tasks/notes (Mode=Auto);
    // проектной — плюс дефолтные привязки к данным её проекта (CollectProjectDefaults).
    // Автопривязка «персоны проекта» из спеки покрыта модулем personas-manage (scoped по
    // проекту) — отдельный тип привязки не нужен. Вызывается ТОЛЬКО из онбординг-финализации
    // (make-default из онбординг-сессии): ручная смена дефолта из настроек существующую
    // персону не трогает — молчаливая дозапись Access=Full+manage была бы тихой эскалацией
    // прав (гейт «только созданная в онбординге» — в FinalizeOnboardingAsync).
    //
    // Идемпотентность РАЗДЕЛЬНА по правам и привязкам: alreadySeeded (Coordinator+Full) гейтит
    // только запись прав (не перетираем пользовательские Specialty/Access между финализациями),
    // а Tool-привязки собираются и пишутся ВСЕГДА — иначе персона, поднятая пользователем до
    // Coordinator+Full вручную ещё внутри онбординга, осталась бы без инструментов: выглядела
    // настроенной, а manage/tasks/notes не получила. Привязки того же ключа не дублируются.
    // virtual — шов для теста «сбой в середине финализации» (R-Б12, M1): подмена бросает,
    // повторный финал обязан довести дело до конца. Поведение от подмены не зависит.
    public virtual Persona SeedDefaultPersonaProfile(string ownerId, Persona persona)
    {
        var alreadySeeded = persona.Access == PersonaAccess.Full
            && persona.Specialty == PersonaSpecialty.Coordinator;
        if (!alreadySeeded)
        {
            persona = _personas.Update(persona.Id, ownerId, name: null, role: null, description: null,
                systemPrompt: null, model: null, effort: null, scope: null, projectId: null,
                color: null, greeting: null, memoryEnabled: null,
                access: PersonaAccess.Full, specialty: PersonaSpecialty.Coordinator);
        }

        // Tool-привязки + проектные собираем в один список и пишем ОДНИМ UpdateBindings
        // (а не двумя-тремя записями): это одна логическая операция досева привязок.
        var bindings = new List<PersonaBinding>(persona.Bindings ?? []);
        var added = false;
        foreach (var key in new[] { "personas-manage", "tasks", "notes" })
        {
            if (bindings.Any(b => b.Type == PersonaBindingType.Tool
                    && string.Equals(b.Target, key, StringComparison.OrdinalIgnoreCase)))
                continue;
            bindings.Add(new PersonaBinding { Type = PersonaBindingType.Tool, Target = key });
            added = true;
        }
        added |= CollectProjectDefaults(persona, ownerId, bindings).Added;
        if (added) persona = _personas.UpdateBindings(persona.Id, ownerId, bindings);

        return persona;
    }

    // --- Эффективный список привязок (A2) ---

    // A2 (разрез §2 «Типовые умения»): Skill-умения специальности наследуются в рантайме, а не
    // копируются. Эффективный список = Skill-умения специальности (в порядке профиля,
    // Inherited=true) + свои привязки персоны (в порядке стора, Inherited=false); порядок —
    // унаследованные первыми. Гашение — по SkillName без учёта регистра (то же сравнение, что
    // FindToolBinding/ValidateAsync): своя Skill-привязка с тем же именем убирает унаследованную —
    // Mode=Off выключает умение целиком (кнопка «Отключить» фронта A3b), другой Mode — собственное
    // решение персоны об этом умении, дублировать его унаследованной копией нельзя.
    // Битый SkillName специальности (без имени) пропускается с логом. Без стора настроек или при
    // Specialty=None список = свои привязки персоны. AI-привязки (Knowledge/Project/…) не
    // наследуются (§7 разреза) — они остаются копией.
    public sealed record EffectiveBinding(PersonaBinding Binding, bool Inherited);

    public IReadOnlyList<EffectiveBinding> EffectiveBindings(string ownerId, Persona? persona)
    {
        var own = persona?.Bindings ?? [];
        var list = new List<EffectiveBinding>();
        if (persona is not null && _specialtySettings is not null
            && persona.Specialty != PersonaSpecialty.None)
        {
            foreach (var entry in _specialtySettings.EffectiveDefaultBindings(ownerId, persona.Specialty))
            {
                if (entry.Type != PersonaBindingType.Skill) continue; // AI-часть профиля — копия, не наследование
                var skillName = entry.SkillName?.Trim();
                if (string.IsNullOrEmpty(skillName))
                {
                    _log.LogWarning("Skill-умение специальности {Specialty} без имени — пропускаю",
                        persona.Specialty);
                    continue;
                }
                if (own.Any(b => b.Type == PersonaBindingType.Skill
                    && string.Equals(b.Target, skillName, StringComparison.OrdinalIgnoreCase)))
                    continue;
                list.Add(new EffectiveBinding(new PersonaBinding
                {
                    Type = PersonaBindingType.Skill,
                    Target = skillName,
                    Condition = entry.Condition,
                    Mode = entry.Mode,
                }, true));
            }
        }
        list.AddRange(own.Select(b => new EffectiveBinding(b, false)));
        return list;
    }

    // Привязки хода: те же, что EffectiveBindings, без Off (смысл прежнего active-фильтра
    // в BuildTurnBlock/BuildSubagentIndex/BuildAlwaysExtracts). Наружу — EffectiveBindings:
    // он несёт признак источника для ответа (фронт A3b). Internal — юнит-тесты проводки
    // (тот же приём, что BuildIndex).
    internal List<PersonaBinding> ActiveBindingsForTurn(string ownerId, Persona persona) =>
        EffectiveBindings(ownerId, persona)
            .Where(e => e.Binding.Mode != PersonaBindingMode.Off)
            .Select(e => e.Binding)
            .ToList();

    // --- Каталог целей ---

    // Известные датасеты владельца: базы знаний его проектов + датасет заметок «{username}:notes».
    // ProjectId != null — датасет проекта (для подсказки «способа» через knowledge_search).
    public IReadOnlyList<(string Id, string Label, string? ProjectId)> KnownDatasets(string ownerId)
    {
        var list = new List<(string, string, string?)>();
        foreach (var p in _projects.GetByOwner(ownerId))
            if (!string.IsNullOrWhiteSpace(p.RootPath)
                && _wkStore.GetByPath(p.RootPath)?.DifyDatasetId is { Length: > 0 } ds)
                list.Add((ds, p.Name, p.Id));
        if (_notesKb?.GetDatasetId(ownerId) is { Length: > 0 } notesDs)
            list.Add((notesDs, "Заметки", null));
        return list;
    }

    // Полный каталог целей-знаний для пикера привязок: датасеты проектов/заметок владельца
    // (с понятными лейблами) + ВСЕ прочие Dify-датасеты, доступные пользователю по правилу
    // префикса. Датасеты Dify именуются «{username}:…»; показываем те, у кого префикса-имени
    // нет вовсе (общие, ничьи) либо префикс совпадает с текущим пользователем; чужие — прячем.
    public async Task<IReadOnlyList<(string Id, string Label, string? ProjectId)>> KnowledgeTargetsAsync(string ownerId)
    {
        var known = KnownDatasets(ownerId);
        if (!_knowledge.IsConfigured) return known;

        var currentUser = _users.GetById(ownerId)?.Username;

        IReadOnlyList<DifyDatasetListItem> all;
        try { all = await _knowledge.ListDatasetsAsync(); }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Не удалось получить список датасетов Dify — показываю только известные");
            return known;
        }

        var byId = new Dictionary<string, (string Id, string Label, string? ProjectId)>();
        foreach (var d in known) byId[d.Id] = d;   // проектные/заметки — приоритетнее (понятный лейбл)

        foreach (var d in all)
        {
            if (byId.ContainsKey(d.Id)) continue;
            if (!IsDatasetVisibleToUser(d.Name, currentUser)) continue;
            var label = StripOwnerPrefix(d.Name, currentUser);
            _datasetLabelCache[d.Id] = label;
            byId[d.Id] = (d.Id, label, null);
        }
        return byId.Values.ToList();
    }

    // Правило видимости датасета по префиксу-имени владельца («{username}:…»):
    //  - нет префикса (двоеточия) → общий/ничей → показываем;
    //  - префикс совпадает с текущим пользователем → показываем;
    //  - префикс другой (чужой пользователь) → прячем.
    internal static bool IsDatasetVisibleToUser(string name, string? currentUser)
    {
        var idx = name.IndexOf(':');
        if (idx <= 0) return true;                       // нет префикса вовсе
        var prefix = name[..idx];
        return !string.IsNullOrEmpty(currentUser)
            && string.Equals(prefix, currentUser, StringComparison.OrdinalIgnoreCase);
    }

    // Отображаемое имя базы: срезаем префикс «{currentUser}:» (у общих датасетов префикса нет).
    private static string StripOwnerPrefix(string name, string? currentUser)
    {
        if (!string.IsNullOrEmpty(currentUser) && name.StartsWith(currentUser + ":", StringComparison.OrdinalIgnoreCase))
            return name[(currentUser.Length + 1)..];
        return name;
    }

    // --- Блок хода ---

    // Блок «Привязанные знания и правила» для системного промпта хода: индекс активных
    // привязок + выжимки Always-источников по тексту хода. null — персоны/привязок нет
    // или в индекс ничего не попало. mountedSections — секции workspace, реально
    // смонтированные сессии (типы без своей секции опускаются).
    public async Task<string?> BuildTurnBlockAsync(string ownerId, string personaId, string turnText,
        IReadOnlyList<string> mountedSections, string? projectId = null)
    {
        var persona = _personas.Get(personaId, ownerId);
        if (persona is null) return null;
        // A2: эффективный список — Skill-умения специальности вместо их копий в сторе
        var active = ActiveBindingsForTurn(ownerId, persona);
        if (active.Count == 0) return null;

        // M2: проект хода — для фильтрации Skill-привязок плагинов по локальности
        // (ProjectCapabilities.PluginsFor): у локального проекта плагины выключены,
        // привязка навыка плагина не попадает в промпт. null — ход без привязки.
        var project = projectId is null ? null : _projects.GetById(projectId);
        var index = BuildIndex(ownerId, active, mountedSections, project);
        // Серверные выжимки: always-источники + auto-привязки знаний к произвольным
        // Dify-датасетам (у которых нет инструмента поиска — подгружаем сами по релевантности).
        var extracts = await BuildExtractsAsync(ownerId, active, turnText, project);
        if (index is null && extracts is null) return null;
        if (index is null) return extracts;
        return extracts is null ? index : index + "\n" + extracts;
    }

    // Статический индекс привязок для ФАЙЛОВОГО САБАГЕНТА (.claude/agents/{handle}.md).
    // Отличия от блока хода: секции workspace неизвестны (сабагента зовут из чужих сессий) —
    // считаем смонтированными read-секции files/knowledge и просим сообщать о недоступном;
    // Always-источники помечаются «(всегда)» — сабагент подгружает их в начале работы сам
    // (серверных выжимок по тексту хода у статического файла нет). null — привязок нет.
    public string? BuildSubagentIndex(string ownerId, Persona persona)
    {
        // A2: тот же эффективный список, что у хода: .md-сабагент получает унаследованные
        // Skill-умения специальности, а не материализованные копии
        var active = ActiveBindingsForTurn(ownerId, persona);
        if (active.Count == 0) return null;

        var mounted = new[] { "files", "knowledge" };
        var lines = new List<string>();
        foreach (var binding in active)
        {
            if (lines.Count >= IndexLimit) break;
            var way = DescribeWay(ownerId, binding, mounted);
            if (way is null) continue;
            var always = binding.Mode == PersonaBindingMode.Always ? " (всегда)" : "";
            var cond = binding.Condition?.Trim();
            lines.Add(string.IsNullOrEmpty(cond)
                ? $"- [{TypeLabel(binding.Type)}]{always} всегда под рукой → {way}"
                : $"- [{TypeLabel(binding.Type)}]{always} Когда: {cond} → {way}");
        }
        if (lines.Count == 0) return null;

        var sb = new StringBuilder();
        sb.AppendLine("## Привязанные знания и правила");
        sb.AppendLine("К тебе привязаны источники знаний и правила. Источники с пометкой «(всегда)» " +
                      "подгрузи указанным способом в начале работы; остальные — когда выполняется их " +
                      "условие. Если указанный инструмент недоступен в этом окружении — скажи об этом " +
                      "и работай без источника, не выдумывай его содержимое.");
        foreach (var line in lines) sb.AppendLine(line);
        return sb.ToString().TrimEnd();
    }

    // Выжимки Always-привязок для one-shot persona_ask: инструментов у one-shot нет,
    // поэтому индекс способов бесполезен — подмешиваем только серверные выжимки
    // по тексту вопроса. null — Always-привязок нет или ничего не нашлось.
    public Task<string?> BuildAlwaysExtractsAsync(string ownerId, Persona persona, string question)
    {
        // A2: тот же эффективный список, что у хода и сабагента (one-shot persona_ask)
        var active = ActiveBindingsForTurn(ownerId, persona);
        if (active.Count == 0) return Task.FromResult<string?>(null);
        return BuildExtractsAsync(ownerId, active, question);
    }

    // Индекс привязок: заголовок + инструкция + строка на привязку (лимит IndexLimit).
    // Привязка с недоступным способом (нет секции workspace, цель не найдена) опускается.
    // Internal — для юнит-тестов чистой логики сборки.
    internal string? BuildIndex(string ownerId, IReadOnlyList<PersonaBinding> active,
        IReadOnlyList<string> mountedSections, Project? project = null)
    {
        var lines = new List<string>();
        foreach (var binding in active)
        {
            if (lines.Count >= IndexLimit) break;
            var way = DescribeWay(ownerId, binding, mountedSections, project);
            if (way is null) continue;
            var cond = binding.Condition?.Trim();
            lines.Add(string.IsNullOrEmpty(cond)
                ? $"- [{TypeLabel(binding.Type)}] всегда под рукой → {way}"
                : $"- [{TypeLabel(binding.Type)}] Когда: {cond} → {way}");
        }
        if (lines.Count == 0) return null;

        var sb = new StringBuilder();
        sb.AppendLine("### Привязанные знания и правила");
        sb.AppendLine("К тебе привязаны источники знаний и правила. Когда выполняется условие " +
                      "источника — сначала подгрузи его указанным способом, затем действуй.");
        foreach (var line in lines) sb.AppendLine(line);
        return sb.ToString().TrimEnd();
    }

    private static string TypeLabel(PersonaBindingType type) => type switch
    {
        PersonaBindingType.Project => "проект",
        PersonaBindingType.ProjectPath => "папка проекта",
        PersonaBindingType.Knowledge => "база знаний",
        PersonaBindingType.Notes => "заметки",
        PersonaBindingType.Tool => "инструмент",
        PersonaBindingType.Skill => "навык",
        PersonaBindingType.ProjectPersonas => "команда проекта",
        PersonaBindingType.ProjectTasks => "задачи проекта",
        _ => "источник",
    };

    // Способ подгрузки источника для строки индекса; null — тип опускается
    // (секция workspace не смонтирована или цель не найдена/удалена).
    private string? DescribeWay(string ownerId, PersonaBinding binding, IReadOnlyList<string> mountedSections,
        Project? turnProject = null)
    {
        switch (binding.Type)
        {
            case PersonaBindingType.Project:
            case PersonaBindingType.ProjectPath:
                {
                    if (!mountedSections.Contains("files")) return null;
                    var project = _projects.GetById(binding.Target);
                    if (project is null || project.OwnerId != ownerId) return null;
                    var path = string.IsNullOrWhiteSpace(binding.Path) ? "" : $", путь \"{binding.Path}\"";
                    return $"mcp__wsp__files_tree/files_read (projectId \"{project.Id}\"{path}, проект «{project.Name}»)";
                }
            case PersonaBindingType.Knowledge:
                {
                    var ds = KnownDatasets(ownerId).FirstOrDefault(d => d.Id == binding.Target);
                    if (ds.Id is not null)
                    {
                        // Датасет проекта ищется workspace-инструментом (нужна секция knowledge);
                        // датасет заметок — семантическим поиском notes-сервера
                        if (ds.ProjectId is not null)
                            return mountedSections.Contains("knowledge")
                                ? $"mcp__wsp__knowledge_search (projectId \"{ds.ProjectId}\", база «{ds.Label}»)"
                                : null;
                        return "mcp__notes__notes_semantic_search (база знаний заметок)";
                    }
                    // Произвольный Dify-датасет (не проект и не заметки): ищется универсальным
                    // инструментом personas-server по id датасета (семантический поиск).
                    var label = _datasetLabelCache.TryGetValue(binding.Target, out var l) ? l : "привязанная база знаний";
                    return $"mcp__personas__knowledge_search (datasetId \"{binding.Target}\", база «{label}»)";
                }
            case PersonaBindingType.Notes:
                {
                    var source = _notes?.GetSources(ownerId).FirstOrDefault(s => s.Key == binding.Target);
                    if (source is null) return null;
                    var folder = string.IsNullOrWhiteSpace(binding.Path) ? "" : $", папка \"{binding.Path}\"";
                    return $"mcp__notes__notes_search/notes_semantic_search (source \"{source.Key}\"{folder}, «{source.Label}»)";
                }
            case PersonaBindingType.Skill:
                {
                    // Плагин владельца: target «plugin:{id}/{skill}» — навык из пакета владельца.
                    // Плагин удалён/выключен → null: привязка тихо пропадает из промпта, без
                    // исключения (ADR-031 §2.5). turnProject — фильтрация по локальности (M2).
                    if (binding.Target.StartsWith("plugin:", StringComparison.OrdinalIgnoreCase))
                    {
                        var pluginSkill = _skills.ResolveOwnerPluginSkill(ownerId, binding.Target, turnProject);
                        if (pluginSkill is null) return null;
                        // M3: в container агенту не дают хостовый путь (в песочнице он другой).
                        // Промпт — «используй навык {slug}:{skill} через Skill-тул» (после C1
                        // --plugin-dir доставляет пакет, Skill-тул его видит), а не путь.
                        return $"используй навык {pluginSkill.Name} через Skill-тул";
                    }
                    var skill = _skills.GetGlobalSkills()
                        .FirstOrDefault(s => string.Equals(s.Name, binding.Target, StringComparison.OrdinalIgnoreCase));
                    if (skill is null) return null;
                    return $"прочитай файл навыка {skill.FilePath} инструментом Read и следуй ему";
                }
            case PersonaBindingType.Tool:
                {
                    // Каталог владельца: у серверов личного реестра ключ «mcp:<ключ>»
                    // живёт не в статическом ToolCatalog, а в записях реестра
                    var label = ToolCatalogFor(ownerId).TryGetValue(binding.Target, out var t)
                        ? t.Label : binding.Target;
                    return $"применяй инструменты «{label}» ({binding.Target})";
                }
            case PersonaBindingType.ProjectPersonas:
                {
                    var project = _projects.GetById(binding.Target);
                    if (project is null || project.OwnerId != ownerId) return null;
                    if (!string.IsNullOrWhiteSpace(binding.Path))
                    {
                        var target = _personas.Get(binding.Path, ownerId);
                        var who = target is null ? binding.Path : PersonaManager.PersonaLabel(target);
                        return $"@{(target?.Handle ?? binding.Path)} — {who} из проекта «{project.Name}», доступна через persona_ask/@упоминание";
                    }
                    return $"вся команда проекта «{project.Name}» — доступна через persona_ask/@упоминание";
                }
            case PersonaBindingType.ProjectTasks:
                {
                    var project = _projects.GetById(binding.Target);
                    if (project is null || project.OwnerId != ownerId) return null;
                    var readOnly = string.Equals(binding.Path, "readonly", StringComparison.OrdinalIgnoreCase);
                    return readOnly
                        ? $"tasks_list/tasks_get с projectId \"{project.Id}\" (проект «{project.Name}», только просмотр)"
                        : $"tasks_create/tasks_update/tasks_list с projectId \"{project.Id}\" (проект «{project.Name}»)";
                }
            default:
                return null;
        }
    }

    // Выжимки Always-привязок по тексту хода: параллельно, с общим failsafe-таймаутом
    // (паттерн BuildPersonaRecallProvider). Упавшие/не успевшие источники молча пропускаются.
    // Auto-привязки знаний сюда НЕ входят — их подгружает сама персона инструментом
    // knowledge_search по условию (для произвольных датасетов гейт по score невозможен:
    // эмбеддинги дают высокий score и на нерелевантный запрос).
    private async Task<string?> BuildExtractsAsync(string ownerId,
        IReadOnlyList<PersonaBinding> active, string turnText, Project? project = null)
    {
        var always = active.Where(b => b.Mode == PersonaBindingMode.Always).Take(AlwaysLimit).ToList();
        if (always.Count == 0) return null;

        var query = turnText.Trim();
        if (query.Length > 500) query = query[..500];
        var timeoutMs = int.TryParse(_config["Persona:BindingsTimeoutMs"], out var t) ? t : 3000;

        var tasks = always.Select(b => ExtractAsync(ownerId, b, query, project)).ToList();
        try { await Task.WhenAny(Task.WhenAll(tasks), Task.Delay(timeoutMs)); }
        catch { /* сбои отдельных источников разбираются ниже по задачам */ }

        var parts = tasks
            .Where(task => task.IsCompletedSuccessfully)
            .Select(task => task.Result)
            .Where(p => !string.IsNullOrWhiteSpace(p))
            .ToList();
        if (parts.Count == 0) return null;

        var sb = new StringBuilder();
        sb.AppendLine("Выжимки из источников режима «всегда» (авто-подбор по текущему сообщению, может быть мимо):");
        foreach (var part in parts) sb.AppendLine(part);
        return sb.ToString().TrimEnd();
    }

    // Выжимка одного источника. Ошибки → warning в лог и null (ход идёт без неё).
    private async Task<string?> ExtractAsync(string ownerId, PersonaBinding binding, string query,
        Project? project = null)
    {
        var maxChars = int.TryParse(_config["Persona:BindingsSnippetMaxChars"], out var m) ? m : 1500;
        try
        {
            var text = binding.Type switch
            {
                PersonaBindingType.Knowledge => await ExtractKnowledgeAsync(ownerId, binding, query),
                PersonaBindingType.Notes => await ExtractNotesAsync(ownerId, binding, query),
                PersonaBindingType.ProjectPath => ExtractProjectFile(ownerId, binding),
                // Плагин владельца (target «plugin:{id}/{skill}») — содержимое из пакета;
                // обычный навык — из глобального каталога. project — фильтрация по локальности (M2).
                PersonaBindingType.Skill => binding.Target.StartsWith("plugin:", StringComparison.OrdinalIgnoreCase)
                    ? _skills.GetOwnerPluginSkillContent(ownerId, binding.Target, project)
                    : _skills.GetSkillContent(binding.Target),
                _ => null, // Project/Tool — только строка индекса, выжимки нет
            };
            if (string.IsNullOrWhiteSpace(text)) return null;
            text = text.Trim();
            if (text.Length > maxChars) text = text[..maxChars] + "…";
            return $"#### {ResolveTargetLabel(ownerId, binding)}\n{text}";
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Выжимка привязки {Type}:{Target}", binding.Type, binding.Target);
            return null;
        }
    }

    private async Task<string?> ExtractKnowledgeAsync(string ownerId, PersonaBinding binding, string query)
    {
        if (query.Length == 0 || !_knowledge.IsConfigured) return null;
        var topK = int.TryParse(_config["Persona:BindingsRecallTopK"], out var k) ? k : 4;
        var chunks = await _knowledge.RetrieveAsync(binding.Target, query, topK);
        if (chunks.Count == 0) return null;
        return string.Join("\n", chunks.Select(c =>
        {
            var content = c.Content.Replace('\n', ' ').Trim();
            // Метка документа + его метаданные (дата встречи/источник и т.п.), если есть
            var meta = c.Metadata is { Count: > 0 }
                ? " · " + string.Join(", ", c.Metadata.Select(kv => $"{kv.Key}: {kv.Value}"))
                : "";
            return $"— [{c.DocumentName}{meta}] {content}";
        }));
    }

    private async Task<string?> ExtractNotesAsync(string ownerId, PersonaBinding binding, string query)
    {
        if (query.Length == 0 || _notesKb is not { } notesKb) return null;
        var topK = int.TryParse(_config["Persona:BindingsRecallTopK"], out var k) ? k : 4;
        var hits = (await notesKb.SearchAsync(ownerId, query, Math.Max(topK, 8)))
            .Where(h => h.Source == binding.Target);
        // Пост-фильтр по папке источника: пути берём из сводок заметок
        if (!string.IsNullOrWhiteSpace(binding.Path))
        {
            var prefix = binding.Path.TrimEnd('/') + "/";
            var paths = (_notes?.GetSummaries(ownerId, binding.Target, null) ?? [])
                .ToDictionary(s => s.Id, s => s.Path);
            hits = hits.Where(h => paths.TryGetValue(h.Id, out var p)
                && p.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
        }
        var top = hits.Take(topK).ToList();
        if (top.Count == 0) return null;
        return string.Join("\n", top.Select(h => $"— [[{h.Title}]] (id: {h.Id}) {h.Snippet}"));
    }

    // Сырое содержимое файла проекта (ProjectPath, указывающий на файл) с байтовым капом.
    // Путь — только через SafeJoin (защита от traversal). Папка/бинарь/нет файла → null.
    private string? ExtractProjectFile(string ownerId, PersonaBinding binding)
    {
        if (string.IsNullOrWhiteSpace(binding.Path)) return null;
        var project = _projects.GetById(binding.Target);
        if (project is null || project.OwnerId != ownerId) return null;
        // Файл локального проекта на устройстве — выжимку сервер не читает (ADR-016 §4)
        if (!Composition.ProjectCapabilityGuard.Allows(project, Composition.ProjectCapabilityArea.FileBound)) return null;
        var capBytes = int.TryParse(_config["Persona:BindingsFileCapBytes"], out var c) ? c : 16384;

        var full = FileService.SafeJoinPublic(project.RootPath, binding.Path);
        if (!File.Exists(full)) return null;
        using var stream = File.OpenRead(full);
        var buffer = new byte[capBytes];
        var read = stream.Read(buffer, 0, capBytes);
        if (read == 0) return null;
        var text = Encoding.UTF8.GetString(buffer, 0, read);
        // Бинарный файл в промпт не тащим
        return text.Contains('\0') ? null : text;
    }

    // Человекочитаемая подпись цели привязки: projectId → имя проекта, datasetId → имя базы,
    // source заметок → его подпись, skill/tool → имя. Не найдена — сам Target.
    public string ResolveTargetLabel(string ownerId, PersonaBinding binding)
    {
        switch (binding.Type)
        {
            case PersonaBindingType.Project:
            case PersonaBindingType.ProjectPath:
                {
                    var name = _projects.GetById(binding.Target)?.Name ?? binding.Target;
                    return string.IsNullOrWhiteSpace(binding.Path) ? name : $"{name}/{binding.Path}";
                }
            case PersonaBindingType.Knowledge:
                // Проектные/заметки — понятный лейбл; прочие Dify-датасеты — из кэша имён
                // (наполняется при листинге целей), иначе фолбэк на id
                return KnownDatasets(ownerId).FirstOrDefault(d => d.Id == binding.Target).Label
                    ?? (_datasetLabelCache.TryGetValue(binding.Target, out var cached) ? cached : binding.Target);
            case PersonaBindingType.Notes:
                {
                    var label = _notes?.GetSources(ownerId)
                        .FirstOrDefault(s => s.Key == binding.Target)?.Label ?? binding.Target;
                    return string.IsNullOrWhiteSpace(binding.Path) ? label : $"{label}/{binding.Path}";
                }
            case PersonaBindingType.Tool:
                return ToolCatalogFor(ownerId).TryGetValue(binding.Target, out var t) ? t.Label : binding.Target;
            case PersonaBindingType.ProjectPersonas:
                {
                    var name = _projects.GetById(binding.Target)?.Name ?? binding.Target;
                    if (string.IsNullOrWhiteSpace(binding.Path)) return name;
                    var target = _personas.Get(binding.Path, ownerId);
                    return target is null ? $"{name}/{binding.Path}" : $"{name}/{PersonaManager.PersonaLabel(target)}";
                }
            case PersonaBindingType.ProjectTasks:
                {
                    var name = _projects.GetById(binding.Target)?.Name ?? binding.Target;
                    return string.Equals(binding.Path, "readonly", StringComparison.OrdinalIgnoreCase)
                        ? $"{name} (только чтение)" : name;
                }
            default:
                return binding.Target;
        }
    }

    // --- Проверка привязок для automation rules ---

    // Есть ли у персоны активная привязка доступа к файлам (Project или ProjectPath).
    public bool HasFileBindingToProject(Persona persona, string projectId) =>
        persona.Bindings?.Any(b => b.Mode != PersonaBindingMode.Off
            && (b.Type == PersonaBindingType.Project || b.Type == PersonaBindingType.ProjectPath)
            && string.Equals(b.Target, projectId, StringComparison.OrdinalIgnoreCase))
        ?? false;

    // Есть ли у персоны активная привязка ProjectTasks.
    public bool HasTaskBindingToProject(Persona persona, string projectId) =>
        persona.Bindings?.Any(b => b.Mode != PersonaBindingMode.Off
            && b.Type == PersonaBindingType.ProjectTasks
            && string.Equals(b.Target, projectId, StringComparison.OrdinalIgnoreCase))
        ?? false;

    // Любая привязка (Project|ProjectPath|ProjectTasks) к проекту.
    public bool HasAnyBindingToProject(Persona persona, string projectId) =>
        HasFileBindingToProject(persona, projectId) || HasTaskBindingToProject(persona, projectId);

    // --- Валидация ---

    // Нормализация Path привязки: forward slashes, без обрамляющих слэшей. null — пусто.
    internal static string? NormalizePath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return null;
        var norm = path.Trim().Replace('\\', '/').Trim('/');
        return norm.Length == 0 ? null : norm;
    }

    // Проверка привязки перед сохранением: цель существует и принадлежит владельцу,
    // Path безопасен, дубликат Type+Target+Path запрещён. existing — текущие привязки
    // персоны (привязка с тем же Id при апдейте не считается дубликатом самой себя).
    // owningPersona — Scope/ProjectId персоны, которой добавляется привязка (нужен только для
    // отклонения ProjectPersonas/ProjectTasks к СВОЕМУ ЖЕ проекту — no-op, персона и так видит
    // свою команду/задачи); null — проверка пропускается (напр. персона ещё не создана).
    // Возвращает текст ошибки или null (ок).
    public async Task<string?> ValidateAsync(string ownerId, PersonaBinding binding,
        IReadOnlyList<PersonaBinding>? existing, Persona? owningPersona = null)
    {
        if (string.IsNullOrWhiteSpace(binding.Target))
            return "Не указана цель привязки (target)";

        // Path: нормализован и без выхода за корень
        if (!string.IsNullOrEmpty(binding.Path))
        {
            var norm = NormalizePath(binding.Path);
            if (norm is null || norm.Split('/').Any(seg => seg is ".." or ".")
                || System.IO.Path.IsPathRooted(binding.Path))
                return "Недопустимый путь привязки (path)";
            binding.Path = norm;
        }

        switch (binding.Type)
        {
            case PersonaBindingType.Project:
            case PersonaBindingType.ProjectPath:
                {
                    var project = _projects.GetById(binding.Target);
                    if (project is null || project.OwnerId != ownerId)
                        return "Проект не найден или недоступен";
                    if (binding.Type == PersonaBindingType.ProjectPath && string.IsNullOrEmpty(binding.Path))
                        return "Для привязки к папке проекта нужен path";
                    break;
                }
            case PersonaBindingType.Knowledge:
                if ((await KnowledgeTargetsAsync(ownerId)).All(d => d.Id != binding.Target))
                    return "База знаний не найдена или недоступна";
                break;
            case PersonaBindingType.Notes:
                if (_notes is null || _notes.GetSources(ownerId).All(s => s.Key != binding.Target))
                    return "Источник заметок не найден";
                break;
            case PersonaBindingType.Skill:
                // Плагин владельца (ADR-031 §2.5): target «plugin:{id}/{skill}» — навык из
                // пакета владельца. Проверяем через шов IPluginSkillResolver: плагин с таким
                // id установлен ВЛАДЕЛЬЦЕМ ПЕРСОНЫ (не чужим), включён, в пакете объявлен
                // такой навык, флаг plugins-mvp вкл. Подсистема выключена (шов null) — понятный
                // отказ, не 500. Не-plugin цели — прежняя проверка по глобальным навыкам.
                if (binding.Target.StartsWith(PluginSkillTarget.Prefix, StringComparison.OrdinalIgnoreCase))
                {
                    if (!PluginSkillTarget.TryParse(binding.Target, out var pluginTarget))
                        return "Некорректная цель привязки навыка плагина (ожидается plugin:{id}/{skill})";
                    if (_pluginSkillResolver is null)
                        return "Подсистема плагинов выключена";
                    var check = _pluginSkillResolver.Check(ownerId, pluginTarget.PluginId, pluginTarget.Skill);
                    if (check is not null)
                        return check.Reason;
                    break;
                }
                if (_skills.GetGlobalSkills()
                        .All(s => !string.Equals(s.Name, binding.Target, StringComparison.OrdinalIgnoreCase)))
                    return "Скилл не найден среди глобальных";
                break;
            case PersonaBindingType.Tool:
                // Сервер личного реестра: ключ живёт не в статическом каталоге, а в записях
                // владельца — сверяемся с ними (протухший ключ роняет весь bindings_set,
                // поэтому удаление сервера подметает свои привязки — PurgeMcpBindings)
                if (IsMcpKey(binding.Target))
                {
                    var serverKey = McpServerKeyOf(binding.Target);
                    if (_mcpRegistry is null
                        || !_mcpRegistry.GetByOwner(ownerId).Any(r =>
                            string.Equals(r.Key, serverKey, StringComparison.OrdinalIgnoreCase)))
                        return $"MCP-сервер «{serverKey}» не найден в вашем реестре";
                    break;
                }
                if (!ToolCatalog.ContainsKey(binding.Target))
                    return $"Неизвестный ключ инструмента: {binding.Target} " +
                           $"(допустимы: {string.Join(", ", ToolCatalog.Keys)})";
                break;
            case PersonaBindingType.ProjectPersonas:
                {
                    var project = _projects.GetById(binding.Target);
                    if (project is null || project.OwnerId != ownerId)
                        return "Проект не найден или недоступен";
                    if (owningPersona is not null && PersonaZone.IsProjectTeam(owningPersona, binding.Target))
                        return "Персона уже в команде этого проекта — привязка к своему же проекту не нужна";
                    if (!string.IsNullOrEmpty(binding.Path))
                    {
                        var target = _personas.Get(binding.Path, ownerId);
                        if (target is null || !PersonaZone.IsProjectTeam(target, binding.Target))
                            return "Персона не найдена в этом проекте";
                    }
                    break;
                }
            case PersonaBindingType.ProjectTasks:
                {
                    var project = _projects.GetById(binding.Target);
                    if (project is null || project.OwnerId != ownerId)
                        return "Проект не найден или недоступен";
                    if (owningPersona is not null && PersonaZone.IsProjectTeam(owningPersona, binding.Target))
                        return "Персона уже в этом проекте — привязка к своему же проекту не нужна";
                    if (!string.IsNullOrEmpty(binding.Path)
                        && !string.Equals(binding.Path, "readonly", StringComparison.OrdinalIgnoreCase))
                        return "Путь привязки ProjectTasks может быть только \"readonly\" или пустым";
                    break;
                }
            default:
                return "Неизвестный тип привязки";
        }

        var duplicate = existing?.FirstOrDefault(b => b.Id != binding.Id
            && b.Type == binding.Type
            && string.Equals(b.Target, binding.Target, StringComparison.OrdinalIgnoreCase)
            && string.Equals(NormalizePath(b.Path), binding.Path, StringComparison.OrdinalIgnoreCase));
        if (duplicate is not null)
            return "Такая привязка уже есть (дубликат type+target+path)";

        return null;
    }

    // --- И-4 (разрез docs/research/shared-projects-personas-cut-2026-11.md §4): одна точка
    // сужения целей привязки для не-владельца ---

    // Можно ли не-владельцу проекта добавить/изменить/удалить эту привязку. Владелец всегда может:
    // его персона привязана к его же пространству. Не-владельцу разрешены только цели ЭТОГО
    // проекта: Project/ProjectPath/ProjectPersonas/ProjectTasks и Notes — с этим projectId,
    // Knowledge — датасет проекта, Tool — без префикса «mcp:», Skill — без «plugin:» (личный
    // реестр и пакет плагинов владельца — дело права Configure, §2). current — существующая
    // привязка (PUT/DELETE), null при добавлении (POST).
    // Отказы: 403 — MCP/плагин-цели (право Configure) и существующие привязки владельца к личным
    // целям (не-владелец их видит, но не меняет и не удаляет); 400 — прочая чужая цель.
    // Возвращает null, если действие разрешено. Отказ по праву не зависит от валидности цели
    // и решается ДО ValidateAsync — тот же порядок, что у [ProjectScope] (403 не зависит от того,
    // есть ли чужой mcp-сервер в реестре).
    public (int Status, string Error)? NonOwnerBindingEditDenied(ProjectRole role, string? projectId,
        PersonaBinding binding, PersonaBinding? current = null)
    {
        if (role == ProjectRole.Owner) return null;

        // Существующая привязка владельца к личной цели (в неё входят и mcp:/plugin:) —
        // участник её не меняет и не удаляет.
        if (current is not null && !IsProjectBoundTarget(projectId, current))
            return (403, "Это привязка владельца к личной цели — участник правит только привязки проекта");

        if (IsOwnerOnlyTarget(binding))
            return (403, "MCP-серверы и навыки плагинов выдаёт персоне только владелец проекта");

        if (!IsProjectBoundTarget(projectId, binding))
            return (400, "Участник может привязывать персону только к данным этого проекта");

        return null;
    }

    // MCP/плагин-цели: ключи живут в личном реестре и пакете плагинов владельца (ToolKeyPrefix,
    // PluginSkillTarget.Prefix — те же разделители, что в ValidateAsync).
    private static bool IsOwnerOnlyTarget(PersonaBinding binding) =>
        (binding.Type == PersonaBindingType.Tool && IsMcpKey(binding.Target))
        || (binding.Type == PersonaBindingType.Skill
            && binding.Target.StartsWith(PluginSkillTarget.Prefix, StringComparison.OrdinalIgnoreCase));

    // Цель — «цель этого проекта» (разрешённый набор не-владельца, И-4).
    private bool IsProjectBoundTarget(string? projectId, PersonaBinding binding)
    {
        switch (binding.Type)
        {
            case PersonaBindingType.Project:
            case PersonaBindingType.ProjectPath:
            case PersonaBindingType.ProjectPersonas:
            case PersonaBindingType.ProjectTasks:
            case PersonaBindingType.Notes:
                return !string.IsNullOrEmpty(projectId)
                    && string.Equals(binding.Target, projectId, StringComparison.OrdinalIgnoreCase);
            case PersonaBindingType.Knowledge:
                if (string.IsNullOrEmpty(projectId) || _projects.GetById(projectId) is not { } project
                    || string.IsNullOrWhiteSpace(project.RootPath)) return false;
                // Датасет проекта — тот же источник, что KnownDatasets строит под ProjectId
                return string.Equals(_wkStore.GetByPath(project.RootPath)?.DifyDatasetId,
                    binding.Target, StringComparison.OrdinalIgnoreCase);
            case PersonaBindingType.Tool:
                return !IsMcpKey(binding.Target);
            case PersonaBindingType.Skill:
                return !binding.Target.StartsWith(PluginSkillTarget.Prefix, StringComparison.OrdinalIgnoreCase);
            default:
                return false;
        }
    }
}
