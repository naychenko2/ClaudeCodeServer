using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services;

// Набор инструментов персоны-консультанта (файлового сабагента). ЯВНЫЙ allow-list —
// deny-by-default: всё, что не перечислено, сабагенту физически недоступно (поле tools
// определения агента). Это ОТДЕЛЬНАЯ политика от PersonaAccessPolicy: та задаёт запреты
// персоны-собеседника, чьи действия одобряет живой пользователь; у сабагента-консультанта
// permission-канала нет вовсе (фоновый контекст), поэтому базовый набор жёстко read-only.
// Write-исключения два: собственная память персоны (pmem-сервер) и режим ИСПОЛНИТЕЛЯ —
// Access=Full вместе со специальностью исполнителя (любой из трёх) или Tester добавляет
// файлы+Bash (радиус поражения ограничен песочницей контейнера и папками, проброшенными в сессию).
public static class PersonaConsultantToolset
{
    // Встроенные read-инструменты CLI: чтение и поиск по файлам зоны сессии
    public static readonly string[] BuiltIn = ["Read", "Grep", "Glob"];

    // Write-набор исполнителя: правки файлов + команды (сборка/тесты)
    public static readonly string[] Executor = ["Write", "Edit", "Bash"];

    // Веб — read-safe; включается по возможности «web» самой персоны
    public static readonly string[] Web = ["WebSearch", "WebFetch"];

    public static readonly string[] TasksRead =
    [
        "mcp__tasks__tasks_list", "mcp__tasks__tasks_search",
        "mcp__tasks__tasks_get", "mcp__tasks__tasks_board_columns",
    ];

    public static readonly string[] NotesRead =
    [
        "mcp__notes__notes_list", "mcp__notes__notes_search", "mcp__notes__notes_read",
        "mcp__notes__notes_backlinks", "mcp__notes__notes_graph", "mcp__notes__notes_semantic_search",
    ];

    // Write-набор заметок: секретарь/координатор/планировщик + аналитик/библиотекарь
    public static readonly string[] NotesWrite =
    [
        "mcp__notes__notes_create", "mcp__notes__notes_update", "mcp__notes__notes_delete",
    ];

    // Write-набор задач: секретарь/координатор/планировщик
    public static readonly string[] TasksWrite =
    [
        "mcp__tasks__tasks_create", "mcp__tasks__tasks_update", "mcp__tasks__tasks_complete",
        "mcp__tasks__tasks_delete", "mcp__tasks__tasks_add_subtask", "mcp__tasks__tasks_toggle_subtask",
    ];

    // Ключ сервера графа кода в MCP-конфиге хода (ClaudeSession.BuildTurnMcpConfig)
    public const string CodeGraphServerKey = "codegraph";

    // Граф кода — три чтения (поиск типа, связи узла, хабы). Включается ТОЛЬКО активной
    // Tool-привязкой codegraph (PersonaBindingsService.ToolBindingActive): сервер графа
    // ездит в конфиг хода лишь проектных сессий, дефолт «всем» раскладывал бы мёртвые
    // ссылки по файлам всех персон подряд
    public static readonly string[] CodeGraphRead =
    [
        $"mcp__{CodeGraphServerKey}__codegraph_find",
        $"mcp__{CodeGraphServerKey}__codegraph_neighbors",
        $"mcp__{CodeGraphServerKey}__codegraph_hubs",
    ];

    public static readonly string[] PersonasRead =
    [
        "mcp__personas__personas_list", "mcp__personas__personas_get",
        "mcp__personas__personas_bindings_list", "mcp__personas__personas_suggest_bindings",
        // personas_automation_list убран: модуль automation монтируется по персоне РОДИТЕЛЬСКОЙ
        // сессии (ключ personas-automation), а этот allow-list строится по консультанту —
        // синхронизировать их нечем, и объявленный инструмент отдавал бы «No such tool available»
        "mcp__personas__knowledge_search",
    ];

    public static readonly string[] WspRead =
    [
        "mcp__wsp__projects_list", "mcp__wsp__projects_get",
        "mcp__wsp__files_tree", "mcp__wsp__files_read", "mcp__wsp__files_search",
        "mcp__wsp__knowledge_search", "mcp__wsp__knowledge_status",
        "mcp__wsp__search_unified", "mcp__wsp__chats_list", "mcp__wsp__chats_history",
    ];

    // Ключ выделенного memory-сервера консультанта в MCP-конфиге хода.
    // Общий префикс "pmem_" завязан на BuiltInMcpServerPrefixes ("mcp__pmem_") в ClaudeSession.
    public static string PmemServerKey(string handle)
    {
        var slug = new string(handle.ToLowerInvariant()
            .Select(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' ? c : '_')
            .ToArray());
        return "pmem_" + slug;
    }

    // Инструменты собственного memory-сервера консультанта: recall (фокус + скоринг) и
    // чтение + запись личной памяти (её собственное решение, что запомнить) + чтение
    // командной памяти проекта. team_memory_remember/forget НЕ выдаются — общие данные
    // команды не для фонового write.
    public static IReadOnlyList<string> MemoryTools(string pmemKey, bool teamMemory)
    {
        var tools = new List<string>
        {
            $"mcp__{pmemKey}__memory_recall",
            $"mcp__{pmemKey}__memory_search", $"mcp__{pmemKey}__memory_list",
            $"mcp__{pmemKey}__memory_remember", $"mcp__{pmemKey}__memory_forget",
        };
        if (teamMemory) tools.Add($"mcp__{pmemKey}__team_memory_list");
        return tools;
    }

    // Персона-исполнитель: write-набор в сабагенте разрешён семейству исполнителя
    // (универсальный/бэкенд/фронтенд — SpecialtyCatalog.IsExecutorKind) и «тестировщику»
    // при полном профиле доступа (не-Full профиль не даёт write независимо от специальности)
    public static bool IsExecutor(Persona persona, ISpecialtyRegistry? registry = null)
    {
        var behaviour = BehaviourOf(persona, registry);
        return persona.Access == PersonaAccess.Full &&
               (SpecialtyCatalog.IsExecutorKind(behaviour)
                || behaviour == PersonaSpecialty.Tester
                || behaviour == PersonaSpecialty.Designer);
    }

    // Поведение персоны (база специальности): у ключа реестра — Base записи, иначе —
    // встроенная специальность. Без реестра ключ даёт None (fail-closed): write-набор
    // не может оказаться шире базы.
    private static PersonaSpecialty BehaviourOf(Persona persona, ISpecialtyRegistry? registry) =>
        !string.IsNullOrWhiteSpace(persona.SpecialtyKey)
        && registry?.TryGetByKey(persona.SpecialtyKey, out var definition) == true
            ? definition.Base
            : persona.Specialty;

    // Полный allow-list консультанта. Custom.DisallowedTools персоны только СУЖАЕТ набор
    // (точное совпадение имени); Access расширить его не может — безопасность сабагента
    // не зависит от профиля, рассчитанного на живой надзор. Единственное расширение —
    // специальность исполнителя (IsExecutor). Гейты tasks/notes/web — эффективные
    // возможности персоны (EffectiveToolEnabled: Tool-привязка приоритетнее Persona.Tools);
    // граф кода — только явная активная привязка (ToolBindingActive, см. CodeGraphRead).
    public static IReadOnlyList<string> Build(Persona persona, bool webAllowed,
        bool tasksAllowed = true, bool notesAllowed = true,
        bool notesWriteAllowed = false, bool tasksWriteAllowed = false,
        bool codeGraphAllowed = false, ISpecialtyRegistry? registry = null)
    {
        var behaviour = BehaviourOf(persona, registry);
        var tools = new List<string>(BuiltIn);
        if (IsExecutor(persona, registry)) tools.AddRange(Executor);
        if (webAllowed) tools.AddRange(Web);
        if (tasksAllowed) tools.AddRange(TasksRead);
        if (notesAllowed) tools.AddRange(NotesRead);
        // write-MCP: двойной гейт — Access != ReadOnly (Custom тоже проходит) + база специальности
        if (notesWriteAllowed
            && persona.Access != PersonaAccess.ReadOnly
            && SpecialtyCatalog.CanWriteNotes(behaviour))
            tools.AddRange(NotesWrite);
        if (tasksWriteAllowed
            && persona.Access != PersonaAccess.ReadOnly
            && SpecialtyCatalog.CanWriteTasks(behaviour))
            tools.AddRange(TasksWrite);
        if (codeGraphAllowed) tools.AddRange(CodeGraphRead);
        tools.AddRange(PersonasRead);
        tools.AddRange(WspRead);
        if (persona.MemoryEnabled)
            tools.AddRange(MemoryTools(PmemServerKey(persona.Handle),
                teamMemory: PersonaZone.OwnProjectId(persona) is not null));

        IEnumerable<string> result = tools.Distinct(StringComparer.Ordinal);
        if (persona.Access == PersonaAccess.Custom && persona.DisallowedTools is { Count: > 0 } denied)
        {
            var deniedSet = denied.Select(t => t.Trim()).Where(t => t.Length > 0)
                .ToHashSet(StringComparer.Ordinal);
            result = result.Where(t => !deniedSet.Contains(t));
        }
        return result.ToList();
    }
}
