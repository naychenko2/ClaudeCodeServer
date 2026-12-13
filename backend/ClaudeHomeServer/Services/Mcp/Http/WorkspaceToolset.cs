using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Filters;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Deploy;
using ClaudeHomeServer.Services.Docs;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Files;
using ClaudeHomeServer.Services.Sessions;

namespace ClaudeHomeServer.Services.Mcp.Http;

/// <summary>
/// Рабочее пространство владельца (wsp: projects/files/knowledge/search/git/kb/chats/deploy)
/// поверх HTTP-транспорта — самый крупный переехавший с node сервер (ADR-012, фаза 2
/// волна 3). Раньше это был mcp/workspace-server: JSON-RPC-фасад, ходивший в наш же REST
/// сервисным JWT. Здесь вызовы идут напрямую в сервисы через DI — HTTP-хопа через
/// собственный Kestrel нет. Общая с REST оркестрация (chats_send/report_up, каталог баз
/// знаний) вынесена в SessionMessagingService/KnowledgeBaseCatalogService — не дублируется.
///
/// Маршрут — <c>POST /mcp/wsp/{sessionId}</c>: хвост несёт СЕССИЮ-ВЫЗЫВАТЕЛЬ (эквивалент env
/// WORKSPACE_PROJECT_ID/WORKSPACE_SECTIONS/WORKSPACE_PROJECT_IDS/WORKSPACE_SELF_SESSION_ID):
/// по ней тулсет живьём, на каждый tools/list и tools/call, резолвит секции и зону проектов
/// формулой SessionManager.BuildWorkspacePlan — той же, что собирает контекст адаптера
/// (урок приёмки волны 2: состав и его отпечаток обязаны считаться ОДНОЙ формулой).
/// Ключ сервера — wsp, НЕ workspace: claude CLI молча отбрасывает сервер с зарезервированным
/// именем workspace из --mcp-config.
///
/// Изоляция (проверяется на КАЖДЫЙ вызов, а не при построении контекста):
/// - сессия из хвоста обязана принадлежать владельцу токена (GetOwned) — чужая это отказ
///   и пустой tools/list (fail-closed);
/// - projectId приходит параметром инструмента и контролируется моделью: проект обязан
///   принадлежать владельцу токена И входить в зону сессии (AllowedProjectIds плана);
///   проверка одинакова для чтения и записи (урок приёмки волны 2 — «запись проверяет
///   только readonly-подмножество»);
/// - все пути файлов — только через FileService.SafeJoin внутри FileService (инвариант
///   проекта: path traversal отбивается там);
/// - секция инструмента проверяется и в составе (ToolsFor), и на вызове (defense-in-depth);
/// - разрушающие операции (files_delete/chats_delete) и запись в чужие чаты (chats_send/
///   chats_report_up) гейтятся DelegatedTurnGate — MVC-фильтр на McpTransportController
///   не применяется вовсе, тулсет зовёт сервисы через DI.
///
/// WORKSPACE_WRITE (фиксация, ADR-012): уже константа "1" со времён снятия WriteIntentGate —
/// write-инструменты в составе всегда; safety-уровень — права персоны (Persona.Tools /
/// ExtraDisallowedTools на уровне CLI: профиль «Только чтение» гасит все мутирующие
/// mcp__wsp__* через PersonaAccessPolicy.ReadOnlyDisallowed — правка волны 3.1) и гейты выше.
///
/// Сторож парности со stdio-веткой отката — WorkspaceToolsetParityTests (index.js заморожен).
/// </summary>
public sealed partial class WorkspaceToolset(
    ProjectManager projects,
    SphereManager groups,
    SessionManager sessions,
    PersonaManager personas,
    FileService files,
    DocumentAiService docAi,
    KnowledgeService knowledge,
    WorkspaceKnowledgeStore workspaceStore,
    ProjectKnowledgeSyncService knowledgeSync,
    UnifiedSearchService search,
    Git.GitService git,
    CommitAttributionService commitAttribution,
    UserStore users,
    TeamMemoryService teamMemory,
    SessionMessagingService messaging,
    TaskManager tasks,
    DefaultAssistantProvisioner provisioner,
    KnowledgeBaseCatalogService knowledgeCatalog,
    ISessionBroadcaster broadcaster,
    SessionContextResolver contextResolver,
    IProjectAccess access,
    ITurnFrameSource frames,
    ITurnActorRegistry turnActors,
    IActorRightGate actorGate,
    // `= null` — при Subsystems:deploy:Enabled=false сервис вертикали в контейнер не попадает,
    // и без значения по умолчанию резолв тулсета падал, не поднимая весь хост (S2a-2, ADR-014).
    // Состав tools/list не меняется: три deploy-ручки остаются объявленными и отвечают отказом
    DeployService? deploy = null,
    INoteAccessor? notes = null,
    // Маршрут персоны (модель/усилие) для chats_create с явным personaId. Необязательный:
    // ручная сборка без резолвера (юнит-тесты) сохраняет прежнее поведение, в DI он есть
    // всегда — регистрацию даёт LlmSubsystem.
    ModelAssignmentResolver? assignments = null) : IMcpParameterizedToolset
{
    // Имя сервера = первый сегмент маршрута POST /mcp/wsp/{sessionId}. Константа —
    // единственная точка правды для URL конфига хода (ClaudeSession)
    public const string ServerName = McpEndpoints.WorkspaceName;

    // Ограничение выдачи files_tree — дерево большого проекта не должно раздувать контекст
    internal const int TreeMaxEntries = 500;
    // Потолок выдачи files_read, как у встроенного Read: файл целиком живёт в контексте
    // до конца сессии, а читают им обычно ради куска. Явный limit больше потолка уважаем —
    // модель попросила осознанно.
    internal const int ReadMaxLines = 2000;

    // Ответы — как у stdio-ветки (JSON.stringify): camelCase, кириллица без экранирования
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web)
    {
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    public string Name => ServerName;
    public string Version => "1.0.0";

    public IReadOnlyList<McpToolSchema> ToolsFor(McpToolCallContext context) =>
        TryResolve(context, out var session, out _, out var plan, out _)
            ? ToolsForSections(plan.Sections, ContextNote(session))
            : [];

    // Контекстная заметка в описании projects_list — как CONTEXT_NOTE stdio-ветки
    // (у неё собиралась из env при старте процесса; здесь — живьём на каждый tools/list)
    internal static string ContextNote(Session session) =>
        session.ProjectId is { } pid
            ? $"Текущая сессия идёт в проекте {pid}."
            : "Текущая сессия — чат вне проекта.";

    // Состав по секциям плана: фильтр полного каталога по карте инструмент → секция.
    // internal для сторожа парности (оси секций stdio-ветки).
    internal static IReadOnlyList<McpToolSchema> ToolsForSections(IReadOnlyCollection<string> sections,
        string contextNote) =>
        AllTools.Where(t => ToolSection[t.Name] == BaseSection || sections.Contains(ToolSection[t.Name]))
            .Select(t => t.Description.Contains(ContextNoteToken)
                ? t with { Description = t.Description.Replace(ContextNoteToken, contextNote) }
                : t)
            .ToList();

    // Псевдо-секция инструментов самого чата (context_list): живут при ЛЮБОМ составе секций.
    // Состав tools/list обязан быть постоянным и не зависеть ни от хода, ни от содержимого
    // контекста — иначе смена состава перезапускает CLI со всеми MCP-серверами.
    internal const string BaseSection = "base";

    // Инструмент → секция (эквивалент TOOL_SECTION stdio-ветки). defense-in-depth:
    // вызов инструмента выключенной секции отбивается даже при ошибке экспозиции состава
    internal static readonly IReadOnlyDictionary<string, string> ToolSection =
        new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["projects_list"] = "projects",
            ["projects_get"] = "projects",
            ["projects_create"] = "projects",
            ["projects_update"] = "projects",
            ["tags_apply"] = "projects",
            ["tags_remove"] = "projects",
            ["files_tree"] = "files",
            ["files_read"] = "files",
            ["files_document_read"] = "files",
            ["files_document_summary"] = "files",
            ["files_document_extract"] = "files",
            ["files_to_markdown"] = "files",
            ["files_write"] = "files",
            ["files_search"] = "files",
            ["files_mkdir"] = "files",
            ["files_rename"] = "files",
            ["knowledge_search"] = "knowledge",
            ["knowledge_status"] = "knowledge",
            ["knowledge_index"] = "knowledge",
            ["search_unified"] = "search",
            ["git_status"] = "git",
            ["git_diff"] = "git",
            ["git_log"] = "git",
            ["git_commit"] = "git_write",
            ["git_stage"] = "git_write",
            ["kb_list"] = "knowledge_bases",
            ["kb_get"] = "knowledge_bases",
            ["kb_search"] = "knowledge_bases",
            ["kb_add_document"] = "knowledge_bases",
            ["context_list"] = BaseSection,
            ["chats_list"] = "chats",
            ["chats_history"] = "chats",
            ["chats_create"] = "chats",
            ["chats_send"] = "chats",
            ["chats_report_up"] = "chats",
            ["chats_update"] = "chats",
            ["chats_archive"] = "chats",
            ["files_delete"] = "destructive",
            ["chats_delete"] = "destructive",
            ["deploy_start"] = "deploy",
            ["deploy_status"] = "deploy",
            ["deploy_rollback"] = "deploy",
        };

    // Инструмент с параметром projectId → группа матрицы ADR-016 §4 (сторож G1: инструмент
    // с projectId без записи здесь краснеет). Для локального проекта не-платформенные
    // инструменты отказывают в CallAsync ДО секции — до диска и до Dify.
    internal static readonly IReadOnlyDictionary<string, ProjectCapabilityArea> ToolCapability =
        new Dictionary<string, ProjectCapabilityArea>(StringComparer.Ordinal)
        {
            ["projects_get"] = ProjectCapabilityArea.Platform,
            ["projects_update"] = ProjectCapabilityArea.Platform,
            ["tags_apply"] = ProjectCapabilityArea.Platform,
            ["tags_remove"] = ProjectCapabilityArea.Platform,
            ["files_tree"] = ProjectCapabilityArea.FileBound,
            ["files_read"] = ProjectCapabilityArea.FileBound,
            ["files_document_read"] = ProjectCapabilityArea.FileBound,
            ["files_document_summary"] = ProjectCapabilityArea.FileBound,
            ["files_document_extract"] = ProjectCapabilityArea.FileBound,
            ["files_to_markdown"] = ProjectCapabilityArea.FileBound,
            ["files_write"] = ProjectCapabilityArea.FileBound,
            ["files_search"] = ProjectCapabilityArea.FileBound,
            ["files_mkdir"] = ProjectCapabilityArea.FileBound,
            ["files_rename"] = ProjectCapabilityArea.FileBound,
            ["files_delete"] = ProjectCapabilityArea.FileBound,
            ["git_status"] = ProjectCapabilityArea.FileBound,
            ["git_diff"] = ProjectCapabilityArea.FileBound,
            ["git_log"] = ProjectCapabilityArea.FileBound,
            ["git_commit"] = ProjectCapabilityArea.FileBound,
            ["git_stage"] = ProjectCapabilityArea.FileBound,
            ["knowledge_search"] = ProjectCapabilityArea.ServerContent,
            ["knowledge_status"] = ProjectCapabilityArea.ServerContent,
            ["knowledge_index"] = ProjectCapabilityArea.ServerContent,
            ["chats_list"] = ProjectCapabilityArea.Platform,
            ["chats_create"] = ProjectCapabilityArea.Platform,
        };

    // Отказ группы для проекта из аргумента. Чужой/неизвестный проект — null: «не найден»
    // ответит сама секция, отказ не должен раскрывать чужие проекты
    private string? CapabilityDenied(string tool, JsonObject arguments, McpToolCallContext context)
    {
        if (!ToolCapability.TryGetValue(tool, out var area) || area == ProjectCapabilityArea.Platform) return null;
        var project = projects.GetById(StringArg(arguments, "projectId"));
        if (project is null || access.Resolve(context.OwnerId, project.Id) is null) return null;
        return ProjectCapabilityGuard.Refusal(project, area) is { } reason
            ? ProjectCapabilityGuard.HubMessage(reason)
            : null;
    }

    /// <summary>Хвост маршрута для конфига хода: единая точка с TryParseRoute.</summary>
    internal static string RouteTail(string sessionId) => sessionId;

    /// <summary>URL эндпоинта в конфиге хода: базовый адрес + маршрут тулсета с хвостом.</summary>
    public static string EndpointFor(string apiUrl, string sessionId) =>
        McpEndpoints.EndpointFor(apiUrl, ServerName) + "/" + RouteTail(sessionId);

    // Один сегмент — id сессии; форма как у resumeSessionId-белого списка (хвост строим мы,
    // но проверяем форму всё равно — он приезжает из URL)
    private static bool TryParseRoute(string? route, out string sessionId)
    {
        sessionId = "";
        if (route is null || route.Split('/').Length != 1) return false;
        if (route.Length is < 1 or > 128 || !route.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))
            return false;
        sessionId = route;
        return true;
    }

    /// <summary>
    /// Резолв хвоста в сессию ВЛАДЕЛЬЦА токена + ЖИВОЙ план сервера (секции и зона —
    /// SessionManager.BuildWorkspacePlan, одна формула с контекстом адаптера). Чужая сессия —
    /// отказ; план null (все секции выключены у персоны) — отказ: stdio-ветка в этом случае
    /// вообще не подключалась бы.
    /// </summary>
    private bool TryResolve(McpToolCallContext context,
        out Session session, out Persona? persona,
        out WorkspaceMcpPlan plan,
        [System.Diagnostics.CodeAnalysis.NotNullWhen(false)] out string? error)
    {
        session = null!;
        persona = null;
        plan = null!;
        if (!TryParseRoute(context.RouteTail, out var sessionId))
        {
            error = "Некорректный маршрут сервера рабочего пространства — вызов отклонён.";
            return false;
        }
        var owned = sessions.GetOwned(sessionId, context.OwnerId);
        if (owned is null)
        {
            error = "Чат-вызыватель не найден или принадлежит другому владельцу — доступ к рабочему пространству закрыт.";
            return false;
        }
        session = owned;
        persona = session.PersonaId is { } pid ? personas.Get(pid, context.OwnerId) : null;
        var resolved = sessions.BuildWorkspacePlan(context.OwnerId, session.ProjectId, persona);
        if (resolved is null)
        {
            error = "Сервер рабочего пространства недоступен этой персоне — все секции выключены привязками.";
            return false;
        }
        plan = resolved;
        error = null;
        return true;
    }

    /// <summary>
    /// Проект из параметра инструмента (контролируется моделью!) с ПОЛНОЙ проверкой:
    /// принадлежит владельцу токена И входит в зону сессии. Одна проверка для чтения и
    /// записи — урок приёмки волны 2 (у tasks запись проверяла только readonly-подмножество,
    /// пропуская запись в любой проект владельца).
    /// </summary>
    private string? ProjectDenied(McpToolCallContext context, WorkspaceMcpPlan plan,
        string? projectId)
    {
        if (string.IsNullOrWhiteSpace(projectId)) return "Не указан projectId";
        if (plan.AllowedProjectIds is { Count: > 0 } allowed && !allowed.Contains(projectId))
            return $"Проект {projectId} вне разрешённой зоны этой сессии";
        var project = projects.GetById(projectId);
        if (project is null || access.Resolve(context.OwnerId, project.Id) is null)
            return $"Проект {projectId} не найден или недоступен";
        return null;
    }

    // Проект с проверкой (ProjectDenied) + сам объект, без двойного чтения стора
    private bool TryGetProject(McpToolCallContext context, WorkspaceMcpPlan plan,
        JsonObject arguments, [System.Diagnostics.CodeAnalysis.NotNullWhen(true)] out Project? project,
        [System.Diagnostics.CodeAnalysis.NotNullWhen(false)] out string? denied)
    {
        project = null;
        var projectId = StringArg(arguments, "projectId");
        denied = ProjectDenied(context, plan, projectId);
        if (denied is not null) return false;
        project = projects.GetById(projectId)!;
        return true;
    }

    // Гейт делегированного хода для деструктива и записи в чужие чаты — та же точка, что
    // [DenyOnDelegatedTurn] на REST-эндпоинтах (фильтр на McpTransportController не
    // применяется вовсе). fail-closed без вызывателя: заголовки кладёт наш конфиг хода всегда
    // (ветка формально недостижима — сессию резолвит TryResolve раньше; защита на будущее).
    // alsoWhenExecutorSuppressed — admin-действия (выкатка): закрыты и на ходе-реакции на доклад
    // исполнителя, как у AdminByStoreHandler — у такого хода тоже нет заказавшего его человека.
    // allowOnStickyRun — отчёт наверх: разрешён, когда делегированным чат держат лишь живые
    // фоновые агенты прошлого делегированного хода, а текущий ход — глубины 0.
    private string? DelegatedDenied(McpToolCallContext context, Session callerSession, string action,
        bool alsoWhenExecutorSuppressed = false, bool allowOnStickyRun = false) =>
        DelegatedTurnGate.Decide(sessions, context.OwnerId, callerSession.Id, action,
            alsoWhenExecutorSuppressed,
            failOpenWhenUnknown: false, allowOnStickyRun: allowOnStickyRun) is { Allowed: false } gate
            ? gate.DenyText
            : null;

    private const string NarrowText =
        "Недоступно в общем проекте: инструмент работает только в рамках проекта этого чата.";

    // Отказ узкой рамки или null. Текст фиксированный — без id и названий из аргументов модели
    // (в них может лежать адрес личных данных владельца).
    private string? NarrowDenied(string tool, JsonObject arguments, McpToolCallContext context, Session session)
    {
        var own = session.ProjectId;
        if (tool == "context_list") return null;
        // Личное пространство и опасные действия: поиск по всему, выкатка, создание/правка проектов,
        // базы знаний владельца (Dify), безвозвратные удаления
        if (tool is "search_unified" or "deploy_start" or "deploy_rollback" or "deploy_status"
            or "files_delete" or "chats_delete" or "projects_create" or "projects_update"
            || tool.StartsWith("kb_", StringComparison.Ordinal))
            return NarrowText;
        // Чат вне проекта (или проект не определён) в узкой рамке ничего своего не имеет
        if (own is null) return NarrowText;
        var requested = OptionalArg(arguments, "projectId");
        if (requested is not null && requested != own) return NarrowText;
        // Чаты без проекта — личное пространство; список/создание обязаны назвать свой проект
        if (tool is "chats_list" or "chats_create" && requested is null) return NarrowText;
        // Метки сессии/задачи: сущность обязана принадлежать своему проекту
        if (tool is "tags_apply" or "tags_remove")
        {
            if (requested is null) return NarrowText;
            if (StringArg(arguments, "entityType").Trim() == "task"
                && tasks.GetById(StringArg(arguments, "entityId").Trim())?.ProjectId != own)
                return NarrowText;
        }
        // Чат-адресат: из своего проекта и виден актору хода (IProjectAccess.ResolveSession); актор
        // неизвестен — отказ (fail-closed)
        if (tool.StartsWith("chats_", StringComparison.Ordinal) && StringArg(arguments, "sessionId") is { Length: > 0 } sid)
        {
            var target = sessions.GetOwned(sid, context.OwnerId);
            var actor = turnActors.Actor(session.Id, context.OwnerId);
            if (target is null || target.ProjectId != own || access.ResolveSession(actor, sid) is null)
                return NarrowText;
        }
        return null;
    }

    public async Task<McpToolCallResult> CallAsync(string tool, JsonObject arguments,
        McpToolCallContext context, CancellationToken ct)
    {
        if (!TryResolve(context, out var session, out var persona, out var plan, out var routeError))
            return Deny(routeError);

        // Секция инструмента обязана быть включённой: состав (ToolsFor) фильтрует экспозицию,
        // а исполнение перепроверяем отдельно — деструктив не должен выполниться даже при
        // ошибке экспозиции (defense-in-depth, урок приёмки волны 2)
        if (!ToolSection.TryGetValue(tool, out var section))
            return Deny($"Неизвестный инструмент: {tool}");
        if (section != BaseSection && !plan.Sections.Contains(section))
            return Deny($"Инструмент {tool} недоступен: секция {section} выключена для этой сессии");
        if (CapabilityDenied(tool, arguments, context) is { } localProject)
            return Deny(localProject);

        // Узкая рамка хода (общий проект, S2a-3a): остаётся только проект чата-вызывателя. Зону плана
        // сужаем до него — ProjectDenied, projects_list и прочие проверки зоны работают как обычно;
        // отдельный отказ — у инструментов вне проекта. Вердикт только читается.
        var frame = frames.Frame(context.CallerSessionId, context.OwnerId);
        if (frame == TurnFrameKind.Narrow)
        {
            if (NarrowDenied(tool, arguments, context, session) is { } narrowDenied)
                return Deny(narrowDenied);
            var own = session.ProjectId!;
            plan = plan with
            {
                AllowedProjectIds = plan.AllowedProjectIds is { Count: > 0 } zone && !zone.Contains(own)
                    ? [SessionManager.NoProjectsZone]
                    : [own],
            };
        }

        // Право актора хода (S2c-6): токен хода — арендатора, поэтому агент участника проверяется по
        // АКТОРУ реестра хода в проекте чата; таблица — default-deny. Только читает, запись не меняет.
        if (actorGate.Denied(ActorToolRights.Workspace, tool, context.CallerSessionId, context.OwnerId,
                session.ProjectId) is { } actorDenied)
            return Deny(actorDenied);

        return section switch
        {
            BaseSection => ContextCall(session, context, plan),
            "projects" => await ProjectsCall(tool, arguments, context, session, plan),
            "files" => await FilesCall(tool, arguments, context, session, plan, ct),
            "knowledge" => await KnowledgeCall(tool, arguments, context, session, plan),
            "search" => await SearchCall(tool, arguments, context, plan),
            "git" or "git_write" => await GitCall(tool, arguments, context, session, plan, ct),
            "knowledge_bases" => await KbCall(tool, arguments, context),
            "chats" => await ChatsCall(tool, arguments, context, session, plan),
            "destructive" => await DestructiveCall(tool, arguments, context, session, plan),
            "deploy" => await DeployCall(tool, arguments, context, session, ct),
            _ => Deny($"Неизвестный инструмент: {tool}"),
        };
    }

    // --- Инструменты чата (context_list) ---

    // Сессия — только вызыватель из хвоста маршрута (TryResolve проверил владельца), параметра
    // нет намеренно: иначе модель спросила бы состав чужого чата. Формат — как у stdio-ветки.
    private McpToolCallResult ContextCall(Session session, McpToolCallContext context,
        WorkspaceMcpPlan plan)
    {
        var all = contextResolver.Resolve(session, context.OwnerId);
        var projectId = session.ProjectId;
        // Битый адрес в состав не отдаём: модель пошла бы его читать и получила отказ
        var warnings = all.Where(e => e.Missing).Select(e =>
            $"не найден: {e.Type} «{(string.IsNullOrEmpty(e.Title) ? e.Id : e.Title)}» ({e.Id}) — "
            + (e.Type == "task" ? "задача не резолвится в этом проекте. " : "файла нет по этому пути. ")
            + "Скажи пользователю: запись в контексте чата устарела.").ToList();
        var entries = all.Where(e => !e.Missing).Select(e => new
        {
            type = e.Type,
            id = e.Id,
            title = e.Title,
            open = e.Type == "file"
                ? (plan.Sections.Contains("files") && projectId is not null
                    ? $"files_read(projectId: \"{projectId}\", path: \"{e.Id}\")"
                    : "встроенным Read — путь указан от корня проекта")
                : e.Type == "task"
                    ? "mcp__tasks__tasks_get(id) — если сервер задач доступен в этом чате"
                    : "открой у себя, если доступен WebFetch",
        }).ToList();
        var note = entries.Count > 0
            ? "Материалы выбрал сам пользователь — это то, о чём он говорит «этот файл», "
              + "«эта задача». Раскрывай их по мере надобности инструментом из поля open."
            : "К этому чату материалы не приложены.";
        return warnings.Count > 0
            ? Json(new { projectId, entries, warnings, note })
            : Json(new { projectId, entries, note });
    }

    // --- Секция projects (projects_* + tags_*) ---

    private async Task<McpToolCallResult> ProjectsCall(string tool, JsonObject arguments,
        McpToolCallContext context, Session session, WorkspaceMcpPlan plan)
    {
        switch (tool)
        {
            case "projects_list":
            {
                var groupName = groups.GetByOwner(context.OwnerId)
                    .ToDictionary(g => g.Id, g => g.Name);
                var query = StringArg(arguments, "query").Trim();
                var items = projects.GetAccessible(context.OwnerId)
                    .Where(p => plan.AllowedProjectIds is not { Count: > 0 } allowed
                        || allowed.Contains(p.Id))
                    .Where(p => query.Length == 0
                        || p.Name.Contains(query, StringComparison.OrdinalIgnoreCase))
                    .Select(p =>
                    {
                        // isCurrent — как stdio (p.id === PROJECT_ID || undefined): ключа нет
                        // у прочих проектов, поэтому словарь, а не анонимный тип
                        var item = new Dictionary<string, object?>
                        {
                            ["id"] = p.Id,
                            ["name"] = p.Name,
                            ["groupName"] = p.GroupId is { } gid
                                && groupName.TryGetValue(gid, out var gn) ? gn : null,
                            ["rootPath"] = p.RootPath,
                            ["sessionCount"] = sessions.CountByProject(p.Id),
                        };
                        if (p.Id == session.ProjectId) item["isCurrent"] = true;
                        return item;
                    })
                    .ToList();
                return Json(items);
            }

            case "projects_get":
            {
                if (!TryGetProject(context, plan, arguments, out var p, out var denied))
                    return Deny(denied);
                return Json(new
                {
                    id = p.Id,
                    name = p.Name,
                    rootPath = p.RootPath,
                    groupId = p.GroupId,
                    systemPrompt = p.SystemPrompt,
                    sessionCount = sessions.CountByProject(p.Id),
                    createdAt = p.CreatedAt,
                    updatedAt = p.UpdatedAt,
                });
            }

            case "projects_create":
            {
                // Сужение зоны: сессии с ограниченным списком проектов новые проекты не создают
                if (plan.AllowedProjectIds is { Count: > 0 })
                    return Deny("Создание проектов недоступно: зона этой сессии ограничена перечисленными проектами");
                var name = StringArg(arguments, "name").Trim();
                if (name.Length == 0) return Deny("Название проекта не может быть пустым");
                // Абсолютный rootPath НЕ принимаем (блокер приёмки волны 3.1): модель сама
                // переносила бы границу SafeJoin, подключив проектом любую папку сервера,
                // после чего файловые инструменты работали бы в ней законно. MCP создаёт
                // проект только в стандартном каталоге владельца; подключение существующей
                // папки — осознанное действие человека через UI (REST). Решение — ADR-012,
                // раздел «Волна 3.1». Параметр в схеме оставлен для паритета со stdio-веткой.
                var rootPath = OptionalArg(arguments, "rootPath");
                if (rootPath is not null)
                    return Deny("Подключение существующей папки недоступно из MCP: создайте проект "
                        + "без rootPath (папка появится в стандартном каталоге) либо попросите "
                        + "пользователя подключить нужную папку через интерфейс.");
                var groupId = OptionalArg(arguments, "groupId");
                // С включённым флагом сфера проекта — решение человека: иначе модель создала бы
                // проект сразу в сфере и выдала персонам сферы доступ в обход человека
                if (!string.IsNullOrEmpty(groupId) && groups.Enabled(context.OwnerId))
                    return Deny("Переносить проект в сферу может только человек");
                if (groups.GroupRefusal(context.OwnerId, groupId) is { } createGroupRefusal)
                    return Deny(createGroupRefusal);
                try
                {
                    var username = users.GetById(context.OwnerId)?.Username ?? context.OwnerId;
                    // Без rootPath на диске создаётся папка в стандартном каталоге — как у
                    // stdio-ветки (она не передавала createDirectory, а REST-default false? —
                    // нет: stdio не слал поля, REST-дефолт CreateDirectory=false; создание
                    // папки при пустом rootPath делает сам ProjectManager.Create)
                    var p = projects.Create(name, rootPath, context.OwnerId, username,
                        createDirectory: false, groupId: groupId);
                    return Json(new { id = p.Id, name = p.Name, rootPath = p.RootPath, groupId = p.GroupId });
                }
                catch (DirectoryNotFoundException ex) { return Deny(ex.Message); }
                catch (ArgumentException ex) { return Deny(ex.Message); }
            }

            case "projects_update":
            {
                if (!TryGetProject(context, plan, arguments, out var p, out var denied))
                    return Deny(denied);
                // Частичное обновление: поле без ключа — не менять; groupId "" — убрать
                // из группы (семантика очистки — по ContainsKey, а не по «пусто = нет
                // параметра», урок приёмки волны 2)
                var name = arguments.ContainsKey("name") ? StringArg(arguments, "name") : null;
                var systemPrompt = arguments.ContainsKey("systemPrompt")
                    ? StringArg(arguments, "systemPrompt") : null;
                var groupId = arguments.ContainsKey("groupId") ? StringArg(arguments, "groupId") : null;
                // С включённым флагом сфера проекта — решение человека: модель её не меняет
                if (arguments.ContainsKey("groupId") && groups.Enabled(context.OwnerId))
                    return Deny("Переносить проект в сферу может только человек");
                if (groups.GroupRefusal(context.OwnerId, groupId) is { } updateGroupRefusal)
                    return Deny(updateGroupRefusal);
                var oldName = p.Name;
                try
                {
                    var updated = projects.Update(p.Id, name, rootPath: null, systemPrompt: systemPrompt,
                        groupId: groupId);
                    // Переименование: best-effort освежить имена Dify-датасетов — как REST
                    // (stdio-ветка ходила через тот же эндпоинт, побочка обязана сохраниться);
                    // сбой не ломает работу по id
                    if (!string.Equals(oldName, updated.Name, StringComparison.Ordinal))
                    {
                        var username = users.GetById(context.OwnerId)?.Username ?? context.OwnerId;
                        var datasetId = ProjectCapabilities.KnowledgeRoot(updated) is { } knowledgeRoot
                            ? workspaceStore.GetByPath(knowledgeRoot)?.DifyDatasetId : null;
                        if (!string.IsNullOrEmpty(datasetId))
                            try { await knowledge.RenameDatasetAsync(datasetId, $"{username}:{updated.Name}"); }
                            catch { /* стухшее имя не критично */ }
                        try { await teamMemory.RenameProjectDatasetAsync(context.OwnerId, updated.Id, username, updated.Name); }
                        catch { /* стухшее имя не критично */ }
                    }
                    return Json(new { id = updated.Id, name = updated.Name, rootPath = updated.RootPath, groupId = updated.GroupId });
                }
                catch (DirectoryNotFoundException ex) { return Deny(ex.Message); }
                catch (ArgumentException ex) { return Deny(ex.Message); }
                catch (KeyNotFoundException) { return Deny($"Проект {p.Id} не найден или недоступен"); }
            }

            case "tags_apply":
            {
                var entityType = StringArg(arguments, "entityType").Trim();
                if (entityType is not ("session" or "task"))
                    return Deny("entityType должен быть \"session\" или \"task\"");
                var entityId = StringArg(arguments, "entityId").Trim();
                if (entityId.Length == 0) return Deny("Не указан entityId");
                var incoming = StringsArg(arguments, "tags")
                    .Select(t => t.Trim()).Where(t => t.Length > 0).ToList();
                if (incoming.Count == 0) return Deny("Список tags пуст");
                var projectId = OptionalArg(arguments, "projectId");

                if (entityType == "session")
                {
                    // session: теги живут на проектной сессии — projectId нужен и для маршрута,
                    // и для реестра
                    if (projectId is null) return Deny("Для session обязателен projectId");
                    if (!TryGetProject(context, plan, arguments, out var project, out var denied))
                        return Deny(denied);
                    var registryAdded = EnsureRegistryTags(project, incoming);
                    var target = sessions.GetByProject(project.Id)
                        .FirstOrDefault(s => s.Id == entityId);
                    if (target is null)
                        return Deny($"Сессия {entityId} не найдена в проекте {project.Id}");
                    var merged = UnionStrings(target.Tags, incoming);
                    var updated = await sessions.UpdateAsync(entityId, context.OwnerId,
                        name: null, model: null, effort: null, tags: merged);
                    var answer = new Dictionary<string, object?>
                    {
                        ["entityType"] = "session",
                        ["id"] = updated?.Id ?? entityId,
                        ["projectId"] = project.Id,
                        ["tags"] = updated?.Tags ?? merged,
                    };
                    if (registryAdded.Count > 0) answer["registryAdded"] = registryAdded;
                    return Json(answer);
                }

                // task: projectId опционален — только для автосоздания в реестре. Сама задача
                // принадлежит владельцу по токену; личные задачи (без проекта) валидны.
                List<string> taskRegistryAdded = [];
                if (projectId is not null)
                {
                    if (!TryGetProject(context, plan, arguments, out var project, out var denied))
                        return Deny(denied);
                    taskRegistryAdded = EnsureRegistryTags(project, incoming);
                }
                var task = tasks.GetById(entityId);
                if (task is null || task.OwnerId != context.OwnerId)
                    return Deny($"Задача {entityId} не найдена.");
                // Зона сессии: при суженной зоне доступен только проектный ряд — личные
                // задачи и чужие проекты вне зоны (правка приёмки волны 3.1: раньше метки
                // менялись у любой задачи владельца)
                if (plan.AllowedProjectIds is { Count: > 0 } allowed
                    && (task.ProjectId is null || !allowed.Contains(task.ProjectId)))
                    return Deny($"Задача {entityId} вне разрешённой зоны этой сессии");
                var mergedLabels = UnionStrings(task.Labels, incoming);
                // Дефект-в-Done с пустым verification бросает EnsureVerificationOnClose на
                // любой правке (переименование, метки, подзадачи) — пробрасываем как Deny,
                // чтобы клиент получил текст правила, а не 500 (находка minor-ревью Глеба).
                TaskItem? updatedTask;
                try
                {
                    // Агентский путь (MCP): isAgentCall=true — гард против затирания
                    // DroppedByHumanAt сработает при попытке изменить статус/исход/вердикт;
                    // правка только меток обычно безобидна, но флаг держит поведение единым
                    updatedTask = tasks.Update(entityId, new UpdateTaskRequest(Labels: mergedLabels),
                        isAgentCall: true);
                }
                catch (InvalidOperationException ex)
                {
                    return Deny(ex.Message);
                }
                // Бродкаст task_updated — как REST-путь (TasksController.Update): без него
                // интерфейс жил бы с устаревшими метками до перезагрузки (блокер волны 3.1;
                // TaskManager.Update бродкаста не делает — он был обязанностью контроллера)
                if (updatedTask is not null)
                    await broadcaster.ToTaskBoard(context.OwnerId, updatedTask.ProjectId, new TaskChangedMessage("updated", updatedTask));
                var taskAnswer = new Dictionary<string, object?>
                {
                    ["entityType"] = "task",
                    ["id"] = entityId,
                    ["projectId"] = projectId ?? task.ProjectId,
                    ["labels"] = mergedLabels,
                };
                if (taskRegistryAdded.Count > 0) taskAnswer["registryAdded"] = taskRegistryAdded;
                return Json(taskAnswer);
            }

            case "tags_remove":
            {
                var entityType = StringArg(arguments, "entityType").Trim();
                if (entityType is not ("session" or "task"))
                    return Deny("entityType должен быть \"session\" или \"task\"");
                var entityId = StringArg(arguments, "entityId").Trim();
                if (entityId.Length == 0) return Deny("Не указан entityId");
                var removing = StringsArg(arguments, "tags")
                    .Select(t => t.Trim()).Where(t => t.Length > 0).ToList();
                if (removing.Count == 0) return Deny("Список tags пуст");
                var projectId = OptionalArg(arguments, "projectId");

                if (entityType == "session")
                {
                    // session: теги живут на проектной сессии — projectId нужен для маршрута
                    if (projectId is null) return Deny("Для session обязателен projectId");
                    if (!TryGetProject(context, plan, arguments, out var project, out var denied))
                        return Deny(denied);
                    var target = sessions.GetByProject(project.Id)
                        .FirstOrDefault(s => s.Id == entityId);
                    if (target is null)
                        return Deny($"Сессия {entityId} не найдена в проекте {project.Id}");
                    // Реестр проекта НЕ чистим: это словарь доступных имён, а не «висящие» теги
                    var (kept, removed) = SubtractStrings(target.Tags, removing);
                    var updated = await sessions.UpdateAsync(entityId, context.OwnerId,
                        name: null, model: null, effort: null, tags: kept);
                    return Json(new Dictionary<string, object?>
                    {
                        ["entityType"] = "session",
                        ["id"] = updated?.Id ?? entityId,
                        ["projectId"] = project.Id,
                        ["tags"] = updated?.Tags ?? kept,
                        ["removed"] = removed,
                    });
                }

                // task: projectId фактически не нужен (реестр не трогаем), при переданном —
                // проверяем владение и зону, чтобы параметр не был тихим обходом проверок
                if (projectId is not null
                    && !TryGetProject(context, plan, arguments, out _, out var taskDenied))
                    return Deny(taskDenied);
                var task = tasks.GetById(entityId);
                if (task is null || task.OwnerId != context.OwnerId)
                    return Deny($"Задача {entityId} не найдена.");
                // Зона сессии — как у tags_apply: при суженной зоне доступен только
                // проектный ряд, личные задачи и чужие проекты вне зоны
                if (plan.AllowedProjectIds is { Count: > 0 } allowed
                    && (task.ProjectId is null || !allowed.Contains(task.ProjectId)))
                    return Deny($"Задача {entityId} вне разрешённой зоны этой сессии");
                var (keptLabels, removedLabels) = SubtractStrings(task.Labels, removing);
                // Дефект-в-Done с пустым verification бросает EnsureVerificationOnClose на
                // любой правке (см. tags_apply) — пробрасываем как Deny.
                TaskItem? updatedTask;
                try
                {
                    updatedTask = tasks.Update(entityId, new UpdateTaskRequest(Labels: keptLabels),
                        isAgentCall: true);
                }
                catch (InvalidOperationException ex)
                {
                    return Deny(ex.Message);
                }
                // Бродкаст task_changed(updated) — как tags_apply (блокер волны 3.1): без него
                // интерфейс жил бы с устаревшими метками до перезагрузки
                if (updatedTask is not null)
                    await broadcaster.ToTaskBoard(context.OwnerId, updatedTask.ProjectId, new TaskChangedMessage("updated", updatedTask));
                return Json(new Dictionary<string, object?>
                {
                    ["entityType"] = "task",
                    ["id"] = entityId,
                    ["projectId"] = projectId ?? task.ProjectId,
                    ["labels"] = keptLabels,
                    ["removed"] = removedLabels,
                });
            }

            default:
                return Deny($"Неизвестный инструмент: {tool}");
        }
    }

    // Автосоздание тегов в реестре проекта: недостающие (case-insensitive) имена добавляются,
    // реестр сохраняется целиком с перенормировкой Order по позиции — как PUT /tags
    // контроллера (stdio-ветка ходила через него). Возвращает добавленные имена.
    private List<string> EnsureRegistryTags(Project project, IReadOnlyList<string> tags)
    {
        var registry = project.TagRegistry ?? [];
        var known = registry.Select(t => t.Name).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var additions = new List<ProjectTag>();
        foreach (var name in tags)
        {
            if (!known.Add(name)) continue;
            additions.Add(new ProjectTag { Name = name, Color = null });
        }
        if (additions.Count == 0) return [];
        var merged = registry.Concat(additions).ToList();
        for (var i = 0; i < merged.Count; i++) merged[i].Order = i;
        projects.UpdateTags(project.Id, merged);
        return additions.Select(a => a.Name).ToList();
    }

    // Объединение списков строк с дедупом по регистру: сохраняем первое вхождение имени,
    // «Bug» и «bug» не плодят дубль (порт stdio-ветки)
    private static List<string> UnionStrings(IEnumerable<string>? existing, IEnumerable<string> incoming)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var result = new List<string>();
        foreach (var raw in (existing ?? Enumerable.Empty<string>()).Concat(incoming))
        {
            var name = (raw ?? "").Trim();
            if (name.Length == 0) continue;
            if (!seen.Add(name)) continue;
            result.Add(name);
        }
        return result;
    }

    // Вычитание списков строк по регистру (компаратор тот же, что у UnionStrings): снимаемые
    // имена сравниваются без учёта регистра, остальные не трогаются. Возвращает итог и реально
    // снятые имена в каноническом написании сущности; отсутствующий тег — не ошибка.
    private static (List<string> Kept, List<string> Removed) SubtractStrings(
        IEnumerable<string>? existing, IEnumerable<string> removing)
    {
        var set = removing.Select(r => r.Trim()).Where(r => r.Length > 0)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var kept = new List<string>();
        var removed = new List<string>();
        foreach (var raw in existing ?? Enumerable.Empty<string>())
        {
            var name = (raw ?? "").Trim();
            if (name.Length == 0) continue;
            if (set.Contains(name)) removed.Add(name);
            else kept.Add(name);
        }
        return (kept, removed);
    }

    // --- Секция files (files_*): все пути — только через FileService (SafeJoin внутри него) ---

    private async Task<McpToolCallResult> FilesCall(string tool, JsonObject arguments,
        McpToolCallContext context, Session session, WorkspaceMcpPlan plan, CancellationToken ct)
    {
        if (!TryGetProject(context, plan, arguments, out var p, out var denied))
            return Deny(denied);
        var root = p.RootPath;
        // S2d-6b-3: актор хода — из реестра хода (тот же источник, что у chats_list, S2d-4e), а не из
        // аргументов: модель может назвать любой id. Актор неизвестен — null: чужое private не
        // отдаётся (fail-closed: неизвестный актор не равен автору).
        var actorId = turnActors.Actor(session.Id, context.OwnerId);

        switch (tool)
        {
            case "files_tree":
            {
                var basePath = StringArg(arguments, "path").Replace('\\', '/').TrimEnd('/');
                IEnumerable<FileEntry> entries;
                try { entries = files.Tree(root, basePath, p.ShowHiddenFiles); }
                catch (DirectoryNotFoundException) { return Deny($"Папка не найдена: {basePath}"); }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
                // Глубина считается от стартовой папки по числу сегментов относительного пути
                var baseDepth = basePath.Length > 0 ? basePath.Split('/').Length : 0;
                var depth = IntArg(arguments, "depth");
                var list = entries
                    .Select(e => (path: e.Path.Replace('\\', '/'), dir: e.IsDirectory, size: e.Size))
                    .Where(e => depth is null or <= 0
                        || e.path.Split('/').Length - baseDepth <= depth.Value)
                    // S2d-6b-3: чужие приватные вложения в дерево не попадают: обход TreeExcludes
                    // отсекает .cc-attachments целиком, но явный путь внутрь поддерева — адресат
                    // модели, и записи фильтруются здесь (свои private и общие вложения остаются).
                    // Гейт канонический: запись через симлинк («L/private/{other}») — та же чужая
                    // запись на диске, что и прямая (a6f5cb15)
                    .Where(e => !PrivateAttachments.IsForeignResolved(root, e.path, actorId))
                    .ToList();
                var truncated = list.Count > TreeMaxEntries;
                if (truncated) list = list.Take(TreeMaxEntries).ToList();
                var answer = new Dictionary<string, object?>
                {
                    ["entries"] = list.Select(e => new Dictionary<string, object?>
                    {
                        ["path"] = e.path,
                        ["dir"] = e.dir,
                        ["size"] = e.size,
                    }).ToList(),
                };
                if (truncated)
                {
                    answer["truncated"] = true;
                    answer["note"] = $"Показаны первые {TreeMaxEntries} записей — уточни path/depth";
                }
                return Json(answer);
            }

            case "files_read":
            {
                var path = StringArg(arguments, "path");
                string content;
                try
                {
                    // S2d-6b-3: чужое приватное вложение — тот же отказ, что у несуществующего
                    // файла: существования не раскрывается
                    if (PrivateAttachments.IsForeignResolved(root, path, actorId))
                        return Deny($"Файл не найден: {path}");
                    if (Directory.Exists(FileService.SafeJoinPublic(root, path)))
                        return Deny("Файл не найден: путь ведёт в папку");
                    // Бинарники — только метаданные: base64 не тащим, он раздул бы контекст
                    var doc = files.GetDocumentInfo(path);
                    if (doc is { } d)
                        return Json(BinaryNote(path, d.Mime, files.GetFileSize(root, path)));
                    if (files.IsBinaryFile(root, path))
                        return Json(BinaryNote(path, BinaryMime(root, path), files.GetFileSize(root, path)));
                    content = files.ReadFile(root, path);
                }
                catch (FileNotFoundException) { return Deny($"Файл не найден: {path}"); }
                catch (DirectoryNotFoundException) { return Deny($"Файл не найден: {path}"); }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
                // Читаем кусками всегда: без потолка полная выдача большого файла оседала в
                // контексте до конца сессии. Явный limit сильнее потолка — модель попросила
                // осознанно; limit: 0 трактуем как «не задан» (иначе nextOffset == offset,
                // и модель ходит по кругу)
                var lines = content.Split('\n');
                var start = Math.Max(0, IntArg(arguments, "offset") ?? 0);
                var limit = IntArg(arguments, "limit") is { } lim && lim > 0 ? lim : ReadMaxLines;
                var slice = lines.Skip(start).Take(limit).ToList();
                var nextOffset = start + slice.Count;
                var truncatedRead = nextOffset < lines.Length;
                var answer = new Dictionary<string, object?>
                {
                    ["path"] = path,
                    ["offsetLines"] = start,
                    ["totalLines"] = lines.Length,
                    ["content"] = string.Join("\n", slice),
                };
                if (truncatedRead)
                {
                    answer["truncated"] = true;
                    answer["nextOffset"] = nextOffset;
                    answer["note"] = $"Показаны строки {start}–{nextOffset - 1} из {lines.Length} — продолжение через offset: {nextOffset}";
                }
                return Json(answer);
            }

            case "files_search":
            {
                var query = StringArg(arguments, "query");
                // S2d-6b-3: актор — зритель поиска (S2d-6b-2): чужие private выпадают из выдачи
                // до Take(100), чужой материал не съедает слоты своих результатов
                var found = files.Search(root, query, actorId)
                    .Select(e => new Dictionary<string, object?>
                    {
                        ["path"] = e.Path.Replace('\\', '/'),
                        ["size"] = e.Size,
                    })
                    .ToList();
                return Json(found);
            }

            case "files_write":
            {
                var path = StringArg(arguments, "path");
                var content = StringArg(arguments, "content");
                // S2d-6b-3 доработка (ревью 426b21ad): запись в чужое private — тот же отказ, что у
                // несуществующего файла: чужой путь не создаётся и не перезаписывается
                if (PrivateAttachments.IsForeignResolved(root, path, actorId))
                    return Deny($"Файл не найден: {path}");
                try
                {
                    if (Directory.Exists(FileService.SafeJoinPublic(root, path)))
                        return Deny("Путь ведёт в папку, а не в файл");
                    try
                    {
                        files.WriteFile(root, path, content);
                    }
                    catch (DirectoryNotFoundException)
                    {
                        // Файла/папки нет — создаём (как stdio-ветка: 404 → create → retry)
                        files.CreateFile(root, path, content);
                    }
                }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
                return Text($"Файл {path} записан в проект {p.Id}.");
            }

            case "files_mkdir":
            {
                var path = StringArg(arguments, "path");
                // S2d-6b-3 доработка (ревью 426b21ad): каталог внутри чужого private — тот же
                // отказ: чужой путь не создаётся
                if (PrivateAttachments.IsForeignResolved(root, path, actorId))
                    return Deny($"Файл не найден: {path}");
                try { files.CreateDirectory(root, path); }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
                return Text($"Папка {path} создана в проекте {p.Id}.");
            }

            case "files_rename":
            {
                var oldPath = StringArg(arguments, "oldPath");
                var newPath = StringArg(arguments, "newPath");
                // S2d-6b-3 доработка (ревью 426b21ad): гейт по ОБОИМ путям. Источник — каталог
                // чужого автора: после переноса путевое правило уже не видит private, и чужой
                // материал оказался бы общим. Цель — чужой путь: в него не пишем. Отказ — как у
                // несуществующего файла, каталог жертвы остаётся на месте
                if (PrivateAttachments.IsForeignResolved(root, oldPath, actorId))
                    return Deny($"Файл не найден: {oldPath}");
                if (PrivateAttachments.IsForeignResolved(root, newPath, actorId))
                    return Deny($"Файл не найден: {newPath}");
                // S2d-6b-3 доработка 2 (дельта-ревью 24c92aef): и сам контейнер — ни источник, ни
                // цель: перенос .cc-attachments или .cc-attachments/private унёс бы private ВСЕХ
                // участников из-под путевого правила (тот же исход, что с чужим каталогом), а
                // перенос В контейнер спрятал бы обычный материал под closed-поддеревом.
                // Та же каноническая формула, что у WebDAV COPY/MOVE и FilesController
                // (PrivateAttachments.IsContainerResolved): и через симлинк в корне — тот же
                // контейнер (a6f5cb15)
                if (PrivateAttachments.IsContainerResolved(root, oldPath))
                    return Deny($"Файл не найден: {oldPath}");
                if (PrivateAttachments.IsContainerResolved(root, newPath))
                    return Deny($"Файл не найден: {newPath}");
                try
                {
                    files.Rename(root, oldPath, newPath);
                    // Комментарии к переименованному документу следуют за новым путём —
                    // привязка не сиротеет (как REST-эндпоинт rename)
                    if (notes is not null)
                        try { notes.RewriteAnnotationTargets(context.OwnerId, p.Id, oldPath, p.Id, newPath, prefix: true); }
                        catch { /* перепись привязок — best-effort, rename уже состоялся */ }
                }
                catch (FileNotFoundException) { return Deny($"Файл не найден: {oldPath}"); }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
                return Text($"{oldPath} → {newPath} (проект {p.Id}).");
            }

            case "files_document_read":
            {
                var path = StringArg(arguments, "path");
                // SafeJoinPublic внутри DocumentAbsPath — под try, как у остальных файловых
                // инструментов: traversal здесь обязан давать отказ, а не исключение (волна 3.1)
                try
                {
                    // S2d-6b-3: чужое приватное вложение — тот же отказ, что у несуществующего файла
                    if (PrivateAttachments.IsForeignResolved(root, path, actorId))
                        return Deny($"Файл не найден: {path}");
                    if (DocumentAbsPath(root, path) is not { } abs)
                        return Deny("Это не документ (pdf/docx/xlsx/pptx)");
                    var md = await docAi.ConvertAsync(abs, ct);
                    return md is null
                        ? Deny("Не удалось конвертировать документ (markitdown недоступен?)")
                        : Json(new Dictionary<string, object?> { ["path"] = path, ["markdown"] = md });
                }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
            }

            case "files_document_summary":
            {
                var path = StringArg(arguments, "path");
                try
                {
                    // S2d-6b-3: чужое приватное вложение — тот же отказ, что у несуществующего файла
                    if (PrivateAttachments.IsForeignResolved(root, path, actorId))
                        return Deny($"Файл не найден: {path}");
                    var text = await GetAiTextAsync(root, path, ct);
                    if (text is null) return Deny("Файл не поддерживается (нужен документ или текст)");
                    var summary = await docAi.SummaryAsync(context.OwnerId, text, ct);
                    return summary is null
                        ? Deny("Не удалось обработать файл")
                        : Json(new Dictionary<string, object?> { ["path"] = path, ["summary"] = summary });
                }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
            }

            case "files_document_extract":
            {
                var path = StringArg(arguments, "path");
                try
                {
                    // S2d-6b-3: чужое приватное вложение — тот же отказ, что у несуществующего файла
                    if (PrivateAttachments.IsForeignResolved(root, path, actorId))
                        return Deny($"Файл не найден: {path}");
                    var text = await GetAiTextAsync(root, path, ct);
                    if (text is null) return Deny("Файл не поддерживается (нужен документ или текст)");
                    var extract = await docAi.ExtractAsync(context.OwnerId, text, ct);
                    return extract is null
                        ? Deny("Не удалось обработать файл")
                        : Json(new
                        {
                            decisions = extract.Decisions,
                            dates = extract.Dates,
                            people = extract.People,
                            actionItems = extract.ActionItems,
                        });
                }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
            }

            case "files_to_markdown":
            {
                var path = StringArg(arguments, "path");
                if (path.Length == 0) return Deny("Нужен путь файла");
                // S2d-6b-3: источник читается по пути — чужое приватное вложение не конвертируется;
                // тот же отказ, что у несуществующего файла
                if (PrivateAttachments.IsForeignResolved(root, path, actorId))
                    return Deny($"Файл не найден: {path}");
                // S2d-6b-3 доработка (ревью 426b21ad): явный targetDir — отдельный путь записи, и он
                // может вести в чужой private (прежний вывод «targetDir здесь не private-путь» держался
                // только пока цель брали рядом с источником). Гейт до конвертации: чужой путь не
                // создаётся, дорогой конвертер не тратится на отказанную запись. Без targetDir цель —
                // рядом с источником, он уже гейтнут выше
                var targetDir = OptionalArg(arguments, "targetDir");
                if (!string.IsNullOrWhiteSpace(targetDir) && PrivateAttachments.IsForeignResolved(root, targetDir!, actorId))
                    return Deny($"Файл не найден: {targetDir}");
                string abs;
                try { abs = FileService.SafeJoinPublic(root, path); }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
                if (!File.Exists(abs)) return Deny("Файл не найден");
                var md = await docAi.ConvertAsync(abs, ct);
                if (md is null)
                    return Deny("Не удалось конвертировать файл (markitdown недоступен или формат не поддержан)");
                // Опционально: восстановить Markdown-разметку локальной моделью (для pdf
                // без структуры)
                if (arguments["enhance"] is JsonValue e && e.TryGetValue<bool>(out var enh) && enh)
                    md = await docAi.EnhanceMarkdownAsync(context.OwnerId, md, ct);
                // Имя целевого .md — по исходному имени; каталог — targetDir (гейтнут выше) или
                // рядом с исходником
                var baseName = Path.GetFileNameWithoutExtension(path) + ".md";
                var dir = string.IsNullOrWhiteSpace(targetDir)
                    ? (Path.GetDirectoryName(path.Replace('\\', '/')) ?? "")
                    : targetDir!.Replace('\\', '/').Trim('/');
                var targetRel = dir.Length == 0 ? baseName : $"{dir}/{baseName}";
                try
                {
                    // Целевая папка может не существовать (указана новая) — создаём
                    if (dir.Length > 0) files.CreateDirectory(root, dir);
                    files.WriteFile(root, targetRel, md);
                }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
                return Json(new Dictionary<string, object?>
                {
                    ["savedPath"] = targetRel,
                    ["note"] = $"Файл трансформирован в Markdown → {targetRel}",
                });
            }

            default:
                return Deny($"Неизвестный инструмент: {tool}");
        }
    }

    // Гейты чужого private и контейнеров были здесь текстовыми (IsForeignPrivate, IsPrivateContainer:
    // SafeJoin + строковые сегменты) и не разыменовывали символьные ссылки: симлинк в корне проекта
    // («L» → .cc-attachments) обходил их, хотя files_* работают по разыменованному пути (дефект
    // a6f5cb15). Формула — в Core, рядом с PrivateAttachments (IsForeignResolved / IsContainerResolved):
    // тот же SafeJoin как первая линия и тот же отказ «за пределы корня» остаётся поведением Core,
    // актор null — любое private чужое (fail-closed, как раньше).

    // Абсолютный путь документа с проверкой, что это просматриваемый документ
    // (pdf/docx/xlsx/pptx). Visio исключён: markitdown его не конвертирует.
    private string? DocumentAbsPath(string root, string path) =>
        files.GetDocumentInfo(path) is not { } d || d.Kind == "visio"
            ? null
            : FileService.SafeJoinPublic(root, path);

    // Текст файла для ИИ-действий (суть/выжимка): бинарный документ → markitdown; текстовый
    // файл → как есть; прочие бинарные → null (как GetAiTextAsync контроллера)
    private async Task<string?> GetAiTextAsync(string root, string path, CancellationToken ct)
    {
        if (Directory.Exists(FileService.SafeJoinPublic(root, path))) return null;
        if (files.GetDocumentInfo(path) is { } d)
        {
            if (d.Kind == "visio") return null;
            var abs = FileService.SafeJoinPublic(root, path);
            return File.Exists(abs) ? await docAi.ConvertAsync(abs, ct) : null;
        }
        return files.IsBinaryFile(root, path) ? null : files.ReadFile(root, path);
    }

    // Ответ на бинарный файл: только метаданные (как stdio-ветка)
    private static Dictionary<string, object?> BinaryNote(string path, string? mime, long size) =>
        new()
        {
            ["path"] = path,
            ["binary"] = true,
            ["mimeType"] = mime,
            ["fileSize"] = size,
            ["note"] = "Бинарный файл — содержимое не возвращается",
        };

    // MIME бинарника — те же ветки, что в FilesController.GetContent (картинка/видео/аудио/прочее)
    private string BinaryMime(string root, string path)
    {
        var ext = Path.GetExtension(path).TrimStart('.').ToLowerInvariant();
        if (FileService.IsVideoFile(path))
            return ext switch
            {
                "webm" => "video/webm",
                "mov" => "video/quicktime",
                "avi" => "video/x-msvideo",
                "mkv" => "video/x-matroska",
                _ => "video/mp4",
            };
        if (FileService.IsAudioFile(path))
            return ext switch
            {
                "wav" => "audio/wav",
                "ogg" => "audio/ogg",
                "flac" => "audio/flac",
                "aac" => "audio/aac",
                "m4a" => "audio/mp4",
                "opus" => "audio/opus",
                "weba" => "audio/webm",
                _ => "audio/mpeg",
            };
        if (ext == "svg") return "image/svg+xml";
        if (files.IsImageFile(root, path)) return $"image/{ext}";
        return "application/octet-stream";
    }

    // --- Секция knowledge (база знаний ПРОЕКТА) ---

    private async Task<McpToolCallResult> KnowledgeCall(string tool, JsonObject arguments,
        McpToolCallContext context, Session session, WorkspaceMcpPlan plan)
    {
        if (!TryGetProject(context, plan, arguments, out var p, out var denied))
            return Deny(denied);

        switch (tool)
        {
            case "knowledge_search":
            {
                var query = StringArg(arguments, "query").Trim();
                if (query.Length == 0)
                    return Json(new { items = Array.Empty<object>() });
                var datasetId = workspaceStore.GetByPath(p.RootPath)?.DifyDatasetId;
                if (string.IsNullOrEmpty(datasetId))
                    return Json(new { items = Array.Empty<object>(), hint = "знания не проиндексированы" });
                try
                {
                    var topK = Math.Clamp(IntArg(arguments, "topK") ?? 8, 1, 20);
                    var chunks = await knowledge.RetrieveAsync(datasetId, query, topK);
                    return Json(new
                    {
                        items = chunks.Select(c => new
                        {
                            content = c.Content,
                            score = c.Score,
                            documentName = c.DocumentName,
                        }),
                    });
                }
                catch (HttpRequestException ex) { return Deny($"Dify недоступен: {ex.Message}"); }
            }

            case "knowledge_status":
            {
                var wk = workspaceStore.GetByPath(p.RootPath);
                if (string.IsNullOrEmpty(wk?.DifyDatasetId))
                    return Json(new Dictionary<string, object?>
                    {
                        ["indexed"] = false,
                        ["total"] = 0,
                        ["documents"] = Array.Empty<object>(),
                    });
                // Сверка при открытии: подхватить правки, сделанные пока ватчеры не смотрели
                // (как REST GetStatus)
                knowledgeSync.QueueSync(p.RootPath);
                try
                {
                    var docs = await knowledge.ListAllDocumentsAsync(wk.DifyDatasetId);
                    return Json(new Dictionary<string, object?>
                    {
                        ["indexed"] = true,
                        ["total"] = docs.Total,
                        ["documents"] = docs.Data.Select(d => new
                        {
                            name = d.Name,
                            indexingStatus = d.IndexingStatus,
                        }).ToList(),
                    });
                }
                catch (HttpRequestException ex) { return Deny($"Dify недоступен: {ex.Message}"); }
            }

            case "knowledge_index":
            {
                var path = StringArg(arguments, "path");
                // S2d-6b-3 доработка (ревью 426b21ad): индексация читает файл по пути — чужое
                // private не индексируется: тот же отказ, что у несуществующего файла, и он стоит
                // до IndexPathAsync — документ в датасете не создаётся (и чужой текст не уходит в
                // общую базу знаний проекта)
                var actorId = turnActors.Actor(session.Id, context.OwnerId);
                if (PrivateAttachments.IsForeignResolved(p.RootPath, path, actorId))
                    return Deny($"Файл не найден: {path}");
                if (!KnowledgeService.IsKnowledgeIndexable(path))
                    return Deny($"Формат файла не поддерживается для индексирования: {Path.GetExtension(path)}");
                try
                {
                    var username = users.GetById(context.OwnerId)?.Username ?? context.OwnerId;
                    // Идемпотентная индексация через синк-сервис: имя документа = относительный
                    // путь, повторный вызов обновляет документ (не плодит дубль)
                    var (datasetId, doc) = await knowledgeSync.IndexPathAsync(p, username, path);
                    await BroadcastKnowledgeChanged(context.OwnerId, datasetId);
                    return Json(new
                    {
                        document = new { id = doc.Id, name = doc.Name, indexingStatus = doc.IndexingStatus },
                        note = "Документ загружен, индексация выполняется в фоне — статус через knowledge_status.",
                    });
                }
                catch (FileNotFoundException) { return Deny("Файл не найден"); }
                catch (InvalidOperationException ex) { return Deny(ex.Message); }
                catch (HttpRequestException ex) { return Deny($"Dify недоступен: {ex.Message}"); }
            }

            default:
                return Deny($"Неизвестный инструмент: {tool}");
        }
    }

    // Событие knowledge_changed в хаб — тот же канал, что у контроллеров знаний
    private Task BroadcastKnowledgeChanged(string ownerId, string? datasetId) =>
        broadcaster.ToOwner(ownerId,
            new KnowledgeChangedMessage("doc_changed", datasetId));

    // --- Секция search (единый поиск по рабочему пространству) ---

    private async Task<McpToolCallResult> SearchCall(string tool, JsonObject arguments,
        McpToolCallContext context, WorkspaceMcpPlan plan)
    {
        if (tool != "search_unified") return Deny($"Неизвестный инструмент: {tool}");
        var query = StringArg(arguments, "query").Trim();
        if (query.Length == 0) return Json(Array.Empty<object>());
        var limit = Math.Clamp(IntArg(arguments, "limit") ?? 8, 1, 20);
        // Зона сессии режет выдачу: суженная персона не должна видеть заметки и задачи
        // за пределами своих проектов (правка приёмки волны 3.1)
        var hits = await search.SearchAsync(context.OwnerId, query, limit, plan.AllowedProjectIds);
        return Json(hits);
    }

    // --- Секции git (чтение) и git_write (запись): операции в КОРНЕ проекта — как
    // stdio-ветка (она не передавала ?sessionId=, REST RootFor брал корень проекта) ---

    private async Task<McpToolCallResult> GitCall(string tool, JsonObject arguments,
        McpToolCallContext context, Session session, WorkspaceMcpPlan plan,
        CancellationToken ct)
    {
        if (!TryGetProject(context, plan, arguments, out var p, out var denied))
            return Deny(denied);
        var root = p.RootPath;

        try
        {
            switch (tool)
            {
                case "git_status":
                {
                    var status = await git.StatusAsync(p.OwnerId, root, ct);
                    // Детект коммита по сдвигу HEAD — как REST Status (GitController):
                    // без него коммиты мимо продукта (Bash в чате, терминал) выпадали из
                    // атрибуции файлов чатам на этом пути (правка волны 3.1)
                    await commitAttribution.OnStatusRequestAsync(p.OwnerId, root, status.HeadSha);
                    return Json(status);
                }

                case "git_diff":
                {
                    var path = StringArg(arguments, "path");
                    var staged = arguments["staged"] is JsonValue sv
                        && sv.TryGetValue<bool>(out var sb) && sb;
                    // F2-P1b (дефект 3ad0be60): та же дыра, что закрыта в REST-ручке (3c531d5e8).
                    // Для неотслеживаемого файла DiffFileAsync фолбэчит на `git diff --no-index`
                    // (GitService.cs:296-300) и отдаёт содержимое чужого private: путь
                    // .cc-attachments/private/{author}/… несёт id автора и guid вложения — он известен
                    // каждому, кто видел вложение, пока чат был общим. Актор — из реестра хода
                    // (тот же шов, что у files_*, :838); неизвестен — null: любое private чужое
                    // (fail-closed). Гейт — до обращения к git, как ForeignPrivateDenied в REST;
                    // отказ — текст тот же, что у других путевых гейтов тулсета (files_read:891,
                    // knowledge_index:1279): наличия чужого private не раскрываем.
                    var actorId = turnActors.Actor(session.Id, context.OwnerId);
                    if (PrivateAttachments.IsForeignResolved(root, path, actorId))
                        return Deny($"Файл не найден: {path}");
                    // Ответ — { diff } (строка унифицированного diff), как REST
                    var diff = await git.DiffFileAsync(p.OwnerId, root, path, staged, ct);
                    return Json(new { diff });
                }

                case "git_log":
                {
                    var limit = IntArg(arguments, "limit") ?? 100;
                    var branch = OptionalArg(arguments, "branch");
                    return Json(await git.LogAsync(p.OwnerId, root, limit, branch, ct));
                }

                case "git_commit":
                {
                    var message = StringArg(arguments, "message").Trim();
                    if (message.Length == 0) return Deny("Пустое сообщение коммита");
                    // ADR-004 §1, «второй канал»: MCP git_commit коммитит от имени модели —
                    // трейлер CCS-Session/CCS-Task дописывает сервер по сессии-вызывателю
                    // (как AppendDossierTrailer в GitController у stdio-ветки)
                    message = AppendDossierTrailer(message, session);
                    var sha = await git.CommitAsync(p.OwnerId, root, message, amend: false, ct,
                        author: AuthorOfTurn(p, session, context.OwnerId));
                    await BroadcastGitChanged(context.OwnerId, p.Id);
                    return Json(new { sha });
                }

                case "git_stage":
                {
                    var path = StringArg(arguments, "path");
                    await git.StageAsync(p.OwnerId, root, path, ct);
                    await BroadcastGitChanged(context.OwnerId, p.Id);
                    // Ответ — свежий git-статус (как Mutate-обёртка контроллера)
                    return Json(await git.StatusAsync(p.OwnerId, root, ct));
                }

                default:
                    return Deny($"Неизвестный инструмент: {tool}");
            }
        }
        catch (UnauthorizedAccessException) { return Deny("Недопустимый путь"); }
        catch (Git.GitCommandException ex) { return Deny(ex.Message); }
    }

    // Трейлер «Истории решений» для MCP-коммита: сессия-вызыватель + её задача.
    // Без сессии сообщение не трогаем — как у REST (там это коммит человека из UI).
    // Один блок с существующими трейлерами сообщения (ревью R-S3-1) — та же точка, что у
    // WithUserTrailer в GitService: отдельный абзац вывел бы их из блока.
    private static string AppendDossierTrailer(string message, Session? caller)
    {
        if (caller is null) return message;
        var trailer = $"CCS-Session: {caller.Id}"
            + (caller.TaskId is null ? "" : $"\nCCS-Task: {caller.TaskId}");
        return Git.GitService.AppendTrailerBlock(message, trailer);
    }

    // Автор коммита общего проекта (S3-1b): актор идущего хода из серверного реестра
    // (тот же шов, что у chats_* выше по файлу). Актор неизвестен (фон, исполнитель без
    // инициатора) или его нет в сторе — автора нет (fail-closed); личный проект — автора
    // нет: git-конфиг репозитория и есть владелец, поведение прежнее.
    private Git.GitCommitAuthor? AuthorOfTurn(Project p, Session session, string ownerId)
    {
        // Признак общего проекта — единственная точка ProjectAccess.IsShared (W4-T10), как в
        // GitAutoCommitService.AuthorOfTurn: инлайновая копия здесь живала отдельно от определения
        if (!ProjectAccess.IsShared(p)) return null;
        var actorId = turnActors.Actor(session.Id, ownerId);
        if (actorId is null) return null;
        var user = users.GetById(actorId);
        if (user is null) return null;
        return new Git.GitCommitAuthor(actorId, user.DisplayName ?? user.Username, user.Username);
    }

    // Событие git_status_changed в хаб — тот же канал, что у GitController.NotifyChanged
    private Task BroadcastGitChanged(string ownerId, string projectId) =>
        broadcaster.ToProject(projectId, new GitStatusChangedMessage(projectId));

    // --- Секция knowledge_bases (менеджер баз Dify владельца) ---

    private async Task<McpToolCallResult> KbCall(string tool, JsonObject arguments,
        McpToolCallContext context)
    {
        // Username для классификации — из стора (сервисный JWT может не нести claim Name);
        // релевантность баз проверяет каталог на каждый вызов (своя/публичная — доступна,
        // чужая помеченная — нет)
        var username = users.GetById(context.OwnerId)?.Username ?? context.OwnerId;
        try
        {
            switch (tool)
            {
                case "kb_list":
                {
                    // Базы знаний владельца — уровень пользователя, projectId не участвует
                    var (configured, items) = await knowledgeCatalog.ListForUserAsync(username);
                    return Json(new { configured, items });
                }

                case "kb_get":
                {
                    var id = StringArg(arguments, "id");
                    if (id.Length == 0) return Deny("Не указан id базы знаний");
                    var detail = await knowledgeCatalog.GetDetailForUserAsync(username, id);
                    return detail is null
                        ? Deny($"База знаний {id} не найдена или недоступна.")
                        : Json(detail);
                }

                case "kb_search":
                {
                    var id = StringArg(arguments, "id");
                    if (id.Length == 0) return Deny("Не указан id базы знаний");
                    var d = await knowledgeCatalog.ResolveReadableAsync(username, id);
                    if (d is null) return Deny($"База знаний {id} не найдена или недоступна.");
                    var query = StringArg(arguments, "query").Trim();
                    if (query.Length == 0) return Json(new { items = Array.Empty<object>() });
                    var topK = Math.Clamp(IntArg(arguments, "topK") ?? 8, 1, 20);
                    // semantic → чисто по смыслу; fulltext → точные совпадения (как REST)
                    var method = string.Equals(StringArg(arguments, "method"), "fulltext",
                        StringComparison.OrdinalIgnoreCase) ? "full_text_search" : "semantic_search";
                    var chunks = await knowledge.RetrieveAsync(id, query, topK, searchMethod: method);
                    return Json(new
                    {
                        items = chunks.Select(c => new KnowledgeSearchHit(c.Score, c.Content, c.DocumentName)),
                    });
                }

                case "kb_add_document":
                {
                    var id = StringArg(arguments, "id");
                    if (id.Length == 0) return Deny("Не указан id базы знаний");
                    var d = await knowledgeCatalog.ResolveReadableAsync(username, id);
                    if (d is null) return Deny($"База знаний {id} не найдена или недоступна.");
                    var name = StringArg(arguments, "name").Trim();
                    if (name.Length == 0) return Deny("Не задано имя документа");
                    var text = StringArg(arguments, "text");
                    if (text.Length == 0) return Deny("Пустой текст документа");
                    var doc = await knowledge.IndexFileByTextAsync(id, name, text);
                    await BroadcastKnowledgeChanged(context.OwnerId, id);
                    return Json(new { id = doc.Id, name = doc.Name, indexingStatus = doc.IndexingStatus });
                }

                default:
                    return Deny($"Неизвестный инструмент: {tool}");
            }
        }
        catch (HttpRequestException ex) { return Deny($"Dify недоступен: {ex.Message}"); }
    }

    // --- Секция chats ---

    // Чужой приватный чат не виден актору хода ни в одной рамке (FIN3-1, пункт critical FINAL-3):
    // та же точка, что у chats_list (S2d-4e). Актор — из реестра хода;
    // актор неизвестен (фон, исполнитель без инициатора) — приватный не виден (fail-closed).
    // Отказ неотличим от несуществующего чата: «не найдена», существование не раскрываем.
    // Владение (GetOwned) и зона (ProjectDenied) остаются как раньше — гейт добавляет только приватность.
    private string? PrivateChatDenied(Session target, string sessionId, McpToolCallContext context, Session caller) =>
        target.PrivateToUserId is null || sessions.IsVisibleTo(sessionId, turnActors.Actor(caller.Id, context.OwnerId))
            ? null
            : $"Сессия {sessionId} не найдена.";

    private async Task<McpToolCallResult> ChatsCall(string tool, JsonObject arguments,
        McpToolCallContext context, Session session, WorkspaceMcpPlan plan)
    {
        switch (tool)
        {
            case "chats_list":
            {
                IReadOnlyCollection<Session> list;
                if (OptionalArg(arguments, "projectId") is { } pid)
                {
                    if (!TryGetProject(context, plan, arguments, out var p, out var denied))
                        return Deny(denied);
                    list = sessions.GetByProject(p.Id);
                }
                else
                {
                    list = sessions.GetProjectlessChats(context.OwnerId);
                }
                // S2d-4e: список фильтруется по актору хода — та же видимость, что у человеческих
                // списков (S2d-4a): чужой приватный чат не виден даже владельцу проекта, автор свой
                // видит. Актор неизвестен (фон, исполнитель без инициатора) — приватные не видны
                // (fail-closed): приватность некому отнести. Владение и зона — как раньше
                // (TryGetProject, GetProjectlessChats): фильтр добавляет только приватность.
                var actorId = turnActors.Actor(session.Id, context.OwnerId);
                // Архив по умолчанию спрятан — как в интерфейсе, где он живёт за отдельным
                // режимом списка. Признак производный (Session.IsArchived), отдельно не хранится
                var includeArchived = BoolArg(arguments, "includeArchived");
                var visible = list.Where(s => (includeArchived || !s.IsArchived)
                    && (actorId is null ? s.PrivateToUserId is null : sessions.IsVisibleTo(s.Id, actorId)));
                var items = visible.Select(s =>
                {
                    // isSelf — как stdio (s.id === SELF_SESSION_ID || undefined): ключа нет
                    // у чужих сессий
                    var item = new Dictionary<string, object?>
                    {
                        ["id"] = s.Id,
                        ["name"] = s.Name,
                        ["status"] = s.Status.ToString().ToLower(),
                        ["personaId"] = s.PersonaId,
                        ["model"] = s.Model,
                        ["updatedAt"] = s.UpdatedAt,
                        ["isArchived"] = s.IsArchived,
                    };
                    if (s.Id == session.Id) item["isSelf"] = true;
                    return item;
                }).ToList();
                return Json(items);
            }

            case "chats_history":
            {
                var sid = StringArg(arguments, "sessionId");
                var target = sessions.GetOwned(sid, context.OwnerId);
                if (target is null) return Deny($"Сессия {sid} не найдена.");
                // FIN3-1: чужой приватный — неотличим от несуществующего (PrivateChatDenied)
                if (PrivateChatDenied(target, sid, context, session) is { } hidden) return Deny(hidden);
                // Зона сессии: маршрут адресуется по sessionId в обход projectId — суженная
                // зона не должна читать чаты чужих проектов владельца (как stdio-ветка
                // по ответу history)
                if (target.ProjectId is { } targetPid
                    && ProjectDenied(context, plan, targetPid) is { } zoneDenied)
                    return Deny(zoneDenied);
                var all = await sessions.GetHistoryAsync(sid);
                // Компактный срез — тот же, что отдаёт REST (SessionMessagesController.GetHistory):
                // общий маппинг, а не дубль
                var items = all.Select(SessionMessagesController.ToItem)
                    .Where(i => i is not null)
                    .ToList();
                var take = Math.Clamp(IntArg(arguments, "limit") ?? 20, 1, 200);
                return Json(new
                {
                    sessionId = target.Id,
                    name = target.Name,
                    projectId = target.ProjectId,
                    status = target.Status.ToString().ToLower(),
                    total = items.Count,
                    items = items.Skip(Math.Max(0, items.Count - take)),
                });
            }

            case "chats_create":
            {
                var projectId = OptionalArg(arguments, "projectId");
                var name = OptionalArg(arguments, "name");
                var model = OptionalArg(arguments, "model");
                var personaId = OptionalArg(arguments, "personaId");
                // Явный personaId — модель и усилие из его штатного маршрута: единая точка
                // ModelAssignmentResolver.PersonaRoute (фича tier-effort), та же, что у чата
                // от лица персоны (ChatCreation.CreatePersonaChatAsync) и смены собеседника
                // (ChatSettings.SwitchSpeaker). Иначе чат с персоной создавался с дефолтом
                // места «чат с персоной» (CliRoute.UsageKeyFor → ChatPersona) и
                // Session.Effort=null: Session.Model/Effort расходились бы с маршрутом персоны.
                // Модель маршрута НЕ подмешивается в явный аргумент model (дефект beed4992):
                // она едет отдельным признаком personaRouteModel — неявной, как и модель персоны
                // в ChatCreation.CreateAsync: B3-гейты явного выбора (EnsureExplicitModelAllowed/
                // EnsureProjectAdmission) видят только сырой выбор человека. Явный аргумент
                // model не затирается: маршрут заполняет только пробел (model ?? personaRouteModel
                // в фабрике). Сырое усилие (значение шкалы) едет в Session.Effort, подгонка
                // под провайдера — EffortFor на старте хода, здесь её не дублируем.
                var explicitPersona = personaId is null ? null : personas.Get(personaId, context.OwnerId);
                (string? routeModel, string? routeEffort) =
                    explicitPersona is not null && assignments is not null
                        ? assignments.PersonaRoute(explicitPersona, context.OwnerId,
                            LocalActionCatalog.DefaultTierOf(LocalActionCatalog.ChatPersona))
                        : (null, null);
                Session created;
                try
                {
                    if (projectId is not null)
                    {
                        if (!TryGetProject(context, plan, arguments, out var p, out var denied))
                            return Deny(denied);
                        // Персона: явная → она; иначе руководитель проекта; иначе провижн
                        // ассистента — только личного проекта. Правило «персона контекста»,
                        // то же что в SessionsController.Create (W4-B1a доработка 2, финал
                        // ed64271c): в общем проекте без руководителя провижна нет — отказ
                        // тем же машинным кодом, что у REST
                        // Явная персона (R-S2a-8): глобальная чату общего проекта не назначается —
                        // CreateAsync рамку не проверяет, поэтому та же проверка, что в REST. Код
                        // отказа едет в JSON-теле: агент различает его, а не разбирает текст
                        if (personaId is not null)
                        {
                            try { sessions.EnsurePersonasVisibleInFrame(p.Id, new[] { explicitPersona }); }
                            catch (GlobalPersonaInSharedException ex)
                            {
                                return Deny(JsonSerializer.Serialize(
                                    new { error = ex.Message, code = GlobalPersonaInSharedException.Code }, JsonOpts));
                            }
                        }
                        personaId ??= ProjectLeadPersonaId(context.OwnerId, p);
                        if (personaId is null)
                        {
                            // Руководителя нет. В общем проекта провижна личного ассистента нет
                            // никому, включая владельца (S2a-8, финал ed64271c): тот же отказ и
                            // тот же код, что у REST (NoProjectPersonaDenied). Актор-участник
                            // сюда не доходит — chats_create OwnerOnly (ActorRightGate.cs:75-76),
                            // поэтому текст — владелецский. Провижн остаётся правом личного
                            // проекта.
                            if (ProjectAccess.IsShared(p))
                                return Deny(JsonSerializer.Serialize(
                                    new { error = "В проекте нет руководителя — назначьте его в команде проекта",
                                        code = "no_project_persona" }, JsonOpts));
                            personaId = (await provisioner.EnsureAsync(context.OwnerId, default))?.Id;
                            if (personaId is null)
                                return Deny("Новый чат создаётся только с персоной: укажите personaId");
                        }
                        created = await sessions.CreateAsync(p.Id, ClaudeMode.AcceptEdits,
                            resumeSessionId: null, name: name, model: model, effort: routeEffort,
                            personaId: personaId, personaRouteModel: routeModel);
                    }
                    else
                    {
                        personaId ??= (await provisioner.EnsureAsync(context.OwnerId))?.Id;
                        if (personaId is null)
                            return Deny("Новый чат создаётся только с персоной: укажите personaId");
                        created = await sessions.CreateChatAsync(context.OwnerId, ClaudeModeExtensions.ForNewChat(null, hasPersona: true),
                            resumeSessionId: null, name: name, model: model, effort: routeEffort,
                            personaId: personaId, personaRouteModel: routeModel);
                    }
                }
                catch (InvalidOperationException ex) { return Deny(ex.Message); }
                catch (KeyNotFoundException ex) { return Deny(ex.Message); }
                return Json(new { id = created.Id, name = created.Name, projectId = created.ProjectId });
            }

            case "chats_update":
            {
                var sid = StringArg(arguments, "sessionId");
                if (sid.Length == 0) return Deny("Не указан sessionId");
                var name = StringArg(arguments, "name").Trim();
                if (name.Length == 0) return Deny("Название чата пусто");
                var target = sessions.GetOwned(sid, context.OwnerId);
                if (target is null) return Deny($"Сессия {sid} не найдена.");
                // FIN3-1: чужой приватный — неотличим от несуществующего (PrivateChatDenied)
                if (PrivateChatDenied(target, sid, context, session) is { } hidden) return Deny(hidden);
                if (target.ProjectId is { } targetPid
                    && ProjectDenied(context, plan, targetPid) is { } zoneDenied)
                    return Deny(zoneDenied);
                Session? updated;
                try
                {
                    updated = await sessions.UpdateAsync(sid, context.OwnerId, name,
                        model: null, effort: null);
                }
                // Б1: имя ключевого чата фичи задаёт название эпика — старый вход чата его не
                // меняет, нужна подтверждённая команда переименования фичи из чата.
                catch (FeatureChatRenameRequiredException ex)
                {
                    return Deny($"{ex.Message} ({FeatureChatRenameRequiredException.Code})");
                }
                catch (InvalidOperationException ex) { return Deny(ex.Message); }
                catch (KeyNotFoundException) { return Deny($"Сессия {sid} не найдена."); }
                return updated is null
                    ? Deny($"Сессия {sid} не найдена.")
                    : Json(new { id = updated.Id, name = updated.Name, projectId = updated.ProjectId });
            }

            case "chats_archive":
            {
                var sid = StringArg(arguments, "sessionId");
                if (sid.Length == 0) return Deny("Не указан sessionId");
                // Направление обязано быть явным: пропущенный ключ трактовать как «вернуть»
                // нельзя — модель просила бы архив, а получала возврат
                if (arguments["archived"] is not JsonValue av || !av.TryGetValue<bool>(out var archived))
                    return Deny("Не указан archived: true — убрать в архив, false — вернуть");
                var target = sessions.GetOwned(sid, context.OwnerId);
                if (target is null) return Deny($"Сессия {sid} не найдена.");
                // FIN3-1: чужой приватный — неотличим от несуществующего (PrivateChatDenied)
                if (PrivateChatDenied(target, sid, context, session) is { } hidden) return Deny(hidden);
                if (target.ProjectId is { } targetPid
                    && ProjectDenied(context, plan, targetPid) is { } zoneDenied)
                    return Deny(zoneDenied);
                // Тот же гейт, что у chats_send/chats_delete: делегированный ход не
                // распоряжается чужими чатами
                if (DelegatedDenied(context, session, "Архивация чата") is { } gateDenied)
                    return Deny(gateDenied);
                Session? archivedSession;
                try { archivedSession = await sessions.SetArchivedAsync(sid, context.OwnerId, archived); }
                // Идущий ход или живые фоновые агенты — человекочитаемый текст сервиса
                // отдаём как есть (тот же 409, что у REST PUT /api/chats/{id}/archived)
                catch (InvalidOperationException ex) { return Deny(ex.Message); }
                return archivedSession is null
                    ? Deny($"Сессия {sid} не найдена.")
                    : Json(new { id = archivedSession.Id, isArchived = archivedSession.IsArchived });
            }

            case "chats_send":
            {
                var sid = StringArg(arguments, "sessionId");
                if (sid.Length == 0) return Deny("Не указан sessionId");
                // Запрет self-send — рекурсивный ход в собственную сессию (проверка ДО запроса)
                if (sid == session.Id)
                    return Deny("Нельзя писать в собственный чат — chats_send адресован ДРУГИМ сессиям");
                var text = StringArg(arguments, "text").Trim();
                if (text.Length == 0) return Deny("Текст сообщения пуст");
                // AG-1: режим доставки — либо deliver, либо legacy preempt: оба сразу это противоречие,
                // а не комбинация; неизвестное значение не сводится к дефолту. Отказ — до вызова
                // сервиса, без побочных эффектов (тот же ряд аргументных проверок, что выше).
                if (arguments.ContainsKey("deliver") && arguments.ContainsKey("preempt"))
                    return Deny("deliver и preempt нельзя указать вместе — выбери одно: "
                        + "deliver (steer|queue|preempt) или legacy preempt");
                var deliver = OptionalArg(arguments, "deliver");
                if (deliver is { Length: > 0 } && deliver is not ("steer" or "queue" or "preempt"))
                    return Deny("Неизвестное значение deliver: steer|queue|preempt");
                // Оmitted preempt — null, а не fallback=true: дефолт резолвится одной точкой —
                // сервисом (AG-2), тулсет его не дублирует
                bool? preempt = arguments["preempt"] is JsonValue pv && pv.TryGetValue<bool>(out var pb)
                    ? pb : null;
                var target = sessions.GetOwned(sid, context.OwnerId);
                if (target is null) return Deny($"Сессия {sid} не найдена.");
                // FIN3-1: чужой приватный — неотличим от несуществующего (PrivateChatDenied)
                if (PrivateChatDenied(target, sid, context, session) is { } hidden) return Deny(hidden);
                // Зона: при суженной зоне целевой проект проверяем до отправки (как stdio)
                if (target.ProjectId is { } targetPid
                    && ProjectDenied(context, plan, targetPid) is { } zoneDenied)
                    return Deny(zoneDenied);
                // Анти-рекурсия — тот же гейт, что [DenyOnDelegatedTurn] на
                // SessionMessagesController.PostMessage (делегированный ход не пишет
                // в третьи чаты)
                if (DelegatedDenied(context, session, "Отправка сообщения в другой чат") is { } gateDenied)
                    return Deny(gateDenied);
                // Отправка в архивный чат не запрещена, но она и есть активность: по
                // производной модели (IsArchived = ArchivedAt != null && UpdatedAt <= ArchivedAt)
                // сообщение вернуло чат из архива — молчать об этом нельзя
                var wasArchived = target.IsArchived;

                var outcome = await messaging.SendAsync(context.OwnerId, sid, text,
                    callerSessionId: session.Id, senderSessionId: session.Id,
                    agentDepthFallback: 0,
                    wait: OptionalArg(arguments, "wait"),
                    timeoutSec: IntArg(arguments, "timeoutSec"),
                    // Шов AG-2: режим резолвит сервис — тулсет отдаёт как есть (nil если не
                    // указано), свой fallback здесь был бы вторым резолвером
                    deliver: deliver,
                    preempt: preempt);
                var sent = outcome switch
                {
                    SessionMessagingService.SendOutcome.NotFound => Deny($"Сессия {sid} не найдена."),
                    SessionMessagingService.SendOutcome.EmptyText => Deny("Текст сообщения пуст"),
                    SessionMessagingService.SendOutcome.TeamWakeDenied w => Deny(
                        $"Сообщение в чат-штаб недоступно: {w.Reason}. Доложи результат "
                        + "в своей задаче — координатор увидит его, когда человек разрешит продолжить."),
                    // busy/queued/queue_full — не сбой вызова, а ответ по существу: в теле
                    // status и hint, решение (ждать/не ретраить) принимает модель (как stdio)
                    SessionMessagingService.SendOutcome.Busy b => Json(new
                    {
                        status = "busy",
                        currentStatus = b.CurrentStatus.ToString().ToLower(),
                        hint = b.CurrentStatus == SessionStatus.Waiting
                            ? "сессия ждёт подтверждения человека — не вклинивайся; не ретраить чаще раза в 30 секунд и не более 2 раз"
                            : "сессия сейчас выполняет ход — попробуй позже; не ретраить чаще раза в 30 секунд и не более 2 раз",
                    }),
                    SessionMessagingService.SendOutcome.Queued qq => Json(new
                    {
                        status = "queued",
                        position = qq.Position,
                        duplicate = qq.Duplicate,
                        hint = qq.Duplicate
                            ? "такое же сообщение уже стоит в очереди — повторно не отправляй"
                            : "чат занят: сообщение доставлено в очередь и уйдёт после текущего хода. Не ретрай — ответ смотри через chats_history",
                    }),
                    SessionMessagingService.SendOutcome.QueueFull f => Json(new
                    {
                        status = "queue_full",
                        limit = f.Limit,
                        hint = $"в очереди чата уже {f.Limit} сообщений — дождись, пока он их разберёт",
                    }),
                    SessionMessagingService.SendOutcome.Completed c => Json(new
                    {
                        status = "completed",
                        reply = c.Reply,
                        durationMs = c.DurationMs,
                        costUsd = c.CostUsd,
                    }),
                    // Х-W4-73 (дефект 358bfe10): ход детского чата запускает только его
                    // владелец-ребёнок — тот же отказ, что у REST-канала. Deny, а не
                    // status=running: хода нет и не будет, ретраить его бессмысленно.
                    SessionMessagingService.SendOutcome.ChildTurnRefused r => Deny(r.Reason),
                    // AG-1 доработка (вердикт 287e0d21): тот же явный исход, что в REST-ветке.
                    // «running» здесь лгал бы модели: результат по этой реплике не придёт никогда,
                    // и «принято в идущий ход» — другое решение (не ждать и не ретраить).
                    SessionMessagingService.SendOutcome.Steered => Json(new
                    {
                        status = "steered",
                        hint = "принято в идущий ход; отдельного ответа на эту реплику не будет",
                    }),
                    _ => Json(new
                    {
                        status = "running",
                        hint = "ход продолжается — результат позже через chats_history",
                    }),
                };
                // Состояние ПОСЛЕ отправки: доставленное сообщение вернуло чат из архива,
                // busy/queued — ещё нет
                var stillArchived = sessions.GetOwned(sid, context.OwnerId)?.IsArchived ?? false;
                // Волна 1 team-blocker-honest: отправка сообщения в чат исполнителя по
                // задаче-блокеру — координатор сам разбирается с блокером. Дочерний чат
                // идентифицируется по TaskId (он выставляется при создании сессии из штаба).
                // Гасим открытую блокер-карточку штаба, если она висит на этой задаче.
                var targetParent = SessionTaskLinks.ParentSessionId(target, new TaskLookupAdapter(tasks));
                if (target is { TaskId: { } targetTaskId } && targetParent is { } parentId
                    && sessions.GetById(parentId)?.TeamImplement != null)
                {
                    _ = Task.Run(async () =>
                    {
                        try { await sessions.TryResolveBlockerByFactAsync(parentId, targetTaskId,
                            "штаб отправил сообщение исполнителю"); }
                        catch { /* побочный эффект — не валим основной вызов */ }
                    });
                }
                return WithArchiveNote(sent, wasArchived, stillArchived);
            }

            case "chats_report_up":
            {
                var text = StringArg(arguments, "text").Trim();
                if (text.Length == 0) return Deny("Пустой текст отчёта");
                // Анти-рекурсия — тот же гейт, что [DenyOnDelegatedTurn] на
                // SessionMessagesController.ReportUp
                if (DelegatedDenied(context, session, "Отчёт в вышестоящий чат", allowOnStickyRun: true) is { } gateDenied)
                    return Deny(gateDenied);
                // Адресат — родительский чат, его вычисляет сервер по текущей сессии (хвосту)
                var blocker = arguments["blocker"] is JsonValue bv
                    && bv.TryGetValue<bool>(out var bb) && bb;
                var outcome = await messaging.ReportUpAsync(context.OwnerId, session.Id, text, blocker);
                return outcome switch
                {
                    SessionMessagingService.ReportOutcome.EmptyText => Deny("Пустой текст отчёта"),
                    // 400-исходы — не сбой вызова, а ответ по существу (status/hint): модель
                    // не должна ретраить (как stdio-ветка)
                    SessionMessagingService.ReportOutcome.AlreadyReported => Json(new
                    {
                        status = "already_reported",
                        hint = "доклад о завершении этой задачи постановщик уже получил — повторять не нужно",
                    }),
                    SessionMessagingService.ReportOutcome.NoParent => Json(new
                    {
                        status = "no_parent",
                        hint = "у этого чата нет родительского — отчитываться некуда",
                    }),
                    SessionMessagingService.ReportOutcome.TooDeep => Json(new
                    {
                        status = "too_deep",
                        hint = "цепочка автоматических отчётов слишком длинная — доложи человеку в своём чате",
                    }),
                    SessionMessagingService.ReportOutcome.NotFound => Deny("Сессия не найдена."),
                    _ => Json(new { status = "delivered", hint = "отчёт лёг в ленту родительского чата" }),
                };
            }

            default:
                return Deny($"Неизвестный инструмент: {tool}");
        }
    }

    // Пометка об архиве в ответе chats_send: отдельным полем, а не текстом в hint — у
    // completed-исхода hint нет вовсе. Возврат подтверждаем ФАКТИЧЕСКИМ состоянием после
    // отправки, а не намерением: busy/queued сообщение ещё не доставлено, и чат остался
    // спрятанным — обещать возврат в этом случае было бы неправдой
    private static McpToolCallResult WithArchiveNote(McpToolCallResult result, bool wasArchived,
        bool stillArchived)
    {
        if (!wasArchived || result.IsError) return result;
        if (JsonNode.Parse(result.Text) is not JsonObject body) return result;
        body["restoredFromArchive"] = !stillArchived;
        body["archiveHint"] = stillArchived
            ? "чат в архиве: сообщение ещё не доставлено — он вернётся в обычный список, когда уйдёт"
            : "чат был в архиве — это сообщение вернуло его в обычный список; чтобы спрятать "
                + "снова, вызови chats_archive с archived: true";
        return result with { Text = body.ToJsonString(JsonOpts) };
    }

    // Собеседник нового чата проекта: его руководитель (вживую, сирота не считается).
    // Провижн личного ассистента здесь не решается: он возможен только личному проекту,
    // и это решает вызывающий (W4-B1a доработка 2, финал ed64271c) — в общем проекте
    // глобальная персона собеседником быть не может (S2a-8).
    private string? ProjectLeadPersonaId(string ownerId, Project project) =>
        project.DefaultPersonaId is { } leadId
        && personas.Get(leadId, ownerId) is { } lead
        && sessions.PersonaVisibleIn(lead, project.Id)
            ? lead.Id
            : null;

    // --- Секция destructive (безвозвратное удаление): гейт делегированного хода на КАЖДЫЙ
    // вызов — как [DenyOnDelegatedTurn] на REST-эндпоинтах ---

    private async Task<McpToolCallResult> DestructiveCall(string tool, JsonObject arguments,
        McpToolCallContext context, Session session, WorkspaceMcpPlan plan)
    {
        switch (tool)
        {
            case "files_delete":
            {
                if (!TryGetProject(context, plan, arguments, out var p, out var denied))
                    return Deny(denied);
                if (DelegatedDenied(context, session, "Удаление файлов") is { } gateDenied)
                    return Deny(gateDenied);
                var path = StringArg(arguments, "path");
                // S2d-6b-3 доработка (ревью 426b21ad): удаление по пути — чужое private и чужой
                // каталог автора не удаляются рекурсивно: тот же отказ, что у несуществующего файла
                var actorId = turnActors.Actor(session.Id, context.OwnerId);
                if (PrivateAttachments.IsForeignResolved(p.RootPath, path, actorId))
                    return Deny($"Файл не найден: {path}");
                // S2d-6b-3 доработка 2 (дельта-ревью 24c92aef): сам контейнер не удаляется
                // рекурсивно: под ним private всех участников (та же формула, что у WebDAV
                // COPY/MOVE и у files_rename выше)
                if (PrivateAttachments.IsContainerResolved(p.RootPath, path))
                    return Deny($"Файл не найден: {path}");
                try { files.Delete(p.RootPath, path); }
                catch (FileNotFoundException) { return Deny($"Файл не найден: {path}"); }
                catch (UnauthorizedAccessException) { return Deny("Доступ за пределы проекта запрещён"); }
                return Text($"{path} безвозвратно удалён из проекта {p.Id}.");
            }

            case "chats_delete":
            {
                var sid = StringArg(arguments, "sessionId");
                if (sid.Length == 0) return Deny("Не указан sessionId");
                // Удаление собственной сессии оборвало бы текущий ход — запрещаем до запроса
                if (sid == session.Id)
                    return Deny("Нельзя удалить собственный чат — chats_delete адресован ДРУГИМ сессиям");
                var target = sessions.GetOwned(sid, context.OwnerId);
                if (target is null) return Deny($"Сессия {sid} не найдена.");
                // FIN3-1: чужой приватный — неотличим от несуществующего (PrivateChatDenied)
                if (PrivateChatDenied(target, sid, context, session) is { } hidden) return Deny(hidden);
                if (target.ProjectId is { } targetPid
                    && ProjectDenied(context, plan, targetPid) is { } zoneDenied)
                    return Deny(zoneDenied);
                if (DelegatedDenied(context, session, "Удаление чата") is { } gateDenied)
                    return Deny(gateDenied);
                await sessions.DeleteAsync(sid);
                return Text($"Чат {sid} безвозвратно удалён вместе с историей.");
            }

            default:
                return Deny($"Неизвестный инструмент: {tool}");
        }
    }

    // --- Секция deploy (выкатка прода из чата, ADR-010): обёртки тонкие, решения
    // принимает DeployService. Главная задача — изложить отказ так, чтобы он не выглядел
    // успехом: коды содержательны и требуют разных действий человека (порт deployCall) ---

    private async Task<McpToolCallResult> DeployCall(string tool, JsonObject arguments,
        McpToolCallContext context, Session session, CancellationToken ct)
    {
        // Вертикаль выкатки выключена — её сервиса нет, решать нечем. Отказ текстом, как прочие
        // «не на этом сервере» (ADR-014): кодом 500 здесь нечем закрыть, а список инструментов
        // от состояния соседней вертикали не зависит
        if (deploy is null)
            return Deny("Подсистема выкатки выключена (Subsystems:deploy:Enabled=false): "
                + "deploy_start, deploy_status и deploy_rollback на этом сервере не работают");

        // Выкатка — admin-ручка: на делегированном ходу (ход процесса, chats_send) её нет, как и
        // у REST-ветки (AdminByStoreHandler, docs/architecture/mcp-toolsets.md, п. 10) — права админа у человека, а не у хода
        if (DelegatedDenied(context, session, "Выкатка прода", alsoWhenExecutorSuppressed: true) is { } gateDenied)
        {
            Console.Error.WriteLine($"[WorkspaceToolset] Гейт делегированного хода: {tool} отклонён (чат {session.Id})");
            return Deny(gateDenied);
        }
        switch (tool)
        {
            case "deploy_start":
            {
                var result = await deploy.StartAsync(
                    new DeployStartRequest(
                        OptionalArg(arguments, "ref"),
                        BoolArg(arguments, "skipFrontend"),
                        BoolArg(arguments, "skipSandbox"),
                        BoolArg(arguments, "allowDirty")),
                    context.OwnerId, session.Id, ct);
                return DeployRespond(result, "Выкатка", context);
            }

            case "deploy_rollback":
            {
                var result = await deploy.RollbackAsync(OptionalArg(arguments, "releaseId"),
                    context.OwnerId, session.Id, ct);
                return DeployRespond(result, "Откат", context);
            }

            case "deploy_status":
            {
                if (!deploy.Options.Enabled)
                    return Json(new Dictionary<string, object?>
                    {
                        ["enabled"] = false,
                        ["note"] = "Механизм выкатки на этой машине не настроен (секция Deploy выключена). "
                            + "deploy_start и deploy_rollback здесь работать не будут — это настройка администратора, а не сбой.",
                    });
                var state = deploy.Load();
                return Json(new Dictionary<string, object?>
                {
                    ["enabled"] = true,
                    ["current"] = DeployBrief(state.Current),
                    ["running"] = state.Current is { Result: null },
                    ["history"] = state.History.Take(5).Select(DeployBrief).ToList(),
                    ["releases"] = state.Releases.Take(10)
                        .Select(r => new { releaseId = r.Id, sha = r.Sha, createdAt = r.CreatedAt })
                        .ToList(),
                });
            }

            default:
                return Deny($"Неизвестный инструмент: {tool}");
        }
    }

    // Маппинг исхода заявки: Accepted → принято (с предупреждением о перезапуске); отказы —
    // честные тексты с действием (порт deployCall stdio-ветки: 409 занято, 400 параметры/
    // грязное дерево, 503 не настроено)
    private McpToolCallResult DeployRespond(DeployStartResult result, string action,
        McpToolCallContext context)
    {
        switch (result.Status)
        {
            case DeployStartStatus.Accepted:
            {
                var active = sessions.GetAll()
                    .Count(s => s.Status is SessionStatus.Working or SessionStatus.Starting);
                return Json(new Dictionary<string, object?>
                {
                    ["accepted"] = true,
                    ["deployId"] = result.DeployId,
                    ["activeTurns"] = active,
                    ["warning"] = $"{action} принята и пойдёт своим ходом. Сервер будет перезапущен: этот чат "
                        + $"прервётся, а вместе с ним оборвутся идущие сейчас ходы ({active}). Скажи об этом пользователю.",
                    ["next"] = "Итог выкатки придёт отдельным сообщением от уже нового процесса. "
                        + "Ход выкатки виден через deploy_status, пока сервер жив.",
                });
            }
            case DeployStartStatus.AlreadyRunning:
                return Deny($"{action} НЕ запущена: {result.Error ?? "на сервере уже идёт другая выкатка"}. "
                    + "Двух одновременно не бывает — посмотри deploy_status и дождись конца текущей.");
            case DeployStartStatus.DirtyTree:
            {
                var files = result.DirtyFiles ?? [];
                return Deny($"{action} НЕ запущена: в рабочем дереве незакоммиченные изменения "
                    + $"({files.Count}): {string.Join(", ", files.Take(20))}"
                    + (files.Count > 20 ? ", …" : "")
                    + ". Покажи список пользователю и спроси, коммитить ли их. Ехать как есть — "
                    + "только по его явному согласию, повторным вызовом с allowDirty=true: тогда "
                    + "в прод уедет ровно то, что лежит в дереве.");
            }
            case DeployStartStatus.InvalidRef:
            case DeployStartStatus.NoRelease:
                return Deny($"{action} НЕ запущена: {result.Error ?? "запрос отклонён сервером"}. "
                    + "Повторять тот же вызов бессмысленно — исправь параметры или спроси пользователя.");
            case DeployStartStatus.Disabled:
            case DeployStartStatus.Misconfigured:
                return Deny($"{action} НЕ запущена: механизм выкатки на этой машине не настроен "
                    + $"({result.Error}). Это не временный сбой и не занятость — включить контур может только "
                    + "администратор в appsettings.Local.json. Сообщи это пользователю и не повторяй вызов.");
            case DeployStartStatus.Unsupported:
                return Deny($"{action} НЕ запущена: {result.Error}. Это ограничение платформы, а не сбой — "
                    + "повторять тот же вызов бессмысленно; действуй по тексту отказа.");
            default:
                return Deny($"{action} НЕ запущена: {result.Error ?? "внутренняя ошибка сервера"}.");
        }
    }

    // Компактная карточка выкатки (порт brief из stdio-ветки)
    private static Dictionary<string, object?>? DeployBrief(DeployRecord? rec)
    {
        if (rec is null) return null;
        var item = new Dictionary<string, object?>
        {
            ["deployId"] = rec.Id,
            ["kind"] = rec.Kind,
            ["phase"] = rec.Phase,
            ["ref"] = rec.Ref,
            ["sha"] = rec.Sha,
            ["steps"] = rec.Steps.Select(s => $"{s.Name}: {s.Status}").ToList(),
            ["result"] = rec.Result is { } r
                ? new Dictionary<string, object?>
                {
                    ["ok"] = r.Ok,
                    ["status"] = r.Status,
                    ["message"] = r.Message,
                }
                : null,
        };
        // dirty/reported — как stdio (rec.dirty === true || undefined): ключа нет, пока false
        if (rec.Dirty) item["dirty"] = true;
        if (rec.Reported) item["reported"] = true;
        return item;
    }

    // --- Ответы и аргументы ---

    private static McpToolCallResult Text(string text) => new(text);

    private static McpToolCallResult Json<T>(T value) =>
        new(JsonSerializer.Serialize(value, JsonOpts));

    private static McpToolCallResult Deny(string text) => new(text, IsError: true);

    private static string StringArg(JsonObject arguments, string name) =>
        arguments[name] is JsonValue value && value.TryGetValue<string>(out var text) ? text : "";

    private static string? OptionalArg(JsonObject arguments, string name)
    {
        var value = StringArg(arguments, name);
        return value.Length == 0 ? null : value;
    }

    private static int? IntArg(JsonObject arguments, string name) =>
        arguments[name] is JsonValue v && v.TryGetValue<int>(out var i) ? i : null;

    private static bool BoolArg(JsonObject arguments, string name) =>
        arguments[name] is JsonValue v && v.TryGetValue<bool>(out var b) && b;

    private static List<string> StringsArg(JsonObject arguments, string name) =>
        arguments[name] is JsonArray arr
            ? arr.Where(t => t is JsonValue v && v.TryGetValue<string>(out _))
                .Select(t => t!.GetValue<string>()).ToList()
            : [];
}
