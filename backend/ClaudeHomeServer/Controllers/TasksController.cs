// SA2-доработка (R-SA2): реестр гейтов «один ход на версию» (ConcurrentDictionary + SemaphoreSlim).
using System.Collections.Concurrent;
using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Filters;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Docs;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Spend;
using ClaudeHomeServer.Services.Spheres;
using ClaudeHomeServer.Services.Tasks;
// SA1: PlanContinuation* и доступ к продолжению после согласования плана (Services.Team —
// та же сборка, новый шов не заводится).
using ClaudeHomeServer.Services.Team;
// SA2: AppendStoredOnceResult — контракт фасада SessionManager (тип в сигнатуре public-члена).
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Tasks.Projector;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using MvcJsonOptions = Microsoft.AspNetCore.Mvc.JsonOptions;

using ClaudeHomeServer.Services.ChildMode;

namespace ClaudeHomeServer.Controllers;

// Задачи внутри проекта
[ProjectCapability(ProjectCapabilityArea.Platform)]
[ApiController]
[Authorize]
[Route("api/projects/{projectId}/tasks")]
[SubsystemUsage("tasks")]
public class ProjectTasksController(
    TaskManager tasks, ProjectManager projects, PersonaManager personas,
    ISessionBroadcaster broadcaster, PersonaBindingsService bindings,
    ISphereDirectory spheres, SessionManager sessions,
    // Явный резолв доступа к проекту — та же точка, что у FeatureOwnerGate на двери правки
    // (F2-M2); null — fail-closed (проект недоступен)
    IProjectAccess? access = null,
    // B4b (разрез workflow §5 «Запуск»): фоновый подбор маршрута при создании эпика. null —
    // подбора нет (прямая сборка без DI в тестах); в боевом хосте его регистрирует tasks.
    WorkflowRecommender? workflowRecommender = null,
    // Лог нужен только отказу фона (сам сбой модели логирует рекомендатель): null — без лога.
    ILogger<ProjectTasksController>? log = null,
    // Б20d (разрез §14.4): имена кураторов для строки «Эту доску видят: …» на детской доске.
    // null — прямой сборки без DI нет: поле viewers остаётся пустым (имён выдумывать нечем).
    UserStore? users = null) : ControllerBase
{
    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;

    // Признак сервисного токена (FS-XT3, находка 1 ревью 495d9c83): тот же claim, что у гарда
    // Update и у тулсета задач (JwtService.TokenKindClaim). Node mcp/tasks-server зовёт ручку
    // создания под сервисным токеном (mcp/tasks-server/index.js: path = /api/projects/…/tasks)
    // — это агентский путь, не человеческий.
    private bool IsServiceToken =>
        User.FindFirstValue(JwtService.TokenKindClaim) == JwtService.ServiceTokenKind;

    // Проект запроса; доступ проверил [ProjectScope] (чужой — 404)
    private Project? OwnProject(string projectId) => projects.GetById(projectId);

    // Б20d (разрез §14.4): ребёнку открыта доска своего проекта-предмета — все задачи на ней,
    // включая поставленные куратором; чужой проект отказан внутри ручки (not_child_subject).
    // Взрослому — без изменений.
    [ChildAllowed]
    [HttpGet]
    [ProjectScope]
    public IActionResult GetAll(string projectId)
    {
        var project = OwnProject(projectId);
        if (project is null) return NotFound();
        // Список — облегчённый (без Description/ResultMarkdown); полная карточка — GET /api/tasks/{id}.
        // S2c-9: задачи проекта, вызываемые не владельцем, — через единую проекцию участника TaskView
        // (те же поля, что в его карточке, минус тяжёлый текст). «Владелец или участник» берётся из
        // RequestScope, который [ProjectScope] разрешил до действия: новой сверки id вызывающего
        // в контроллере нет.
        var asMember = HttpContext.GetRequestScope().Role != ProjectRole.Owner;
        // Маска чужих приватных чатов (S2d-4b) — обе роли: задачи проекта вызываются и владельцем,
        // и участником, а чужой приватный чат не видит никто из них, кроме его автора.
        var audience = ChatAudience.Viewer(UserId);
        var items = tasks.GetByProject(projectId)
            .Select(t => TaskView.MaskForeignChats(
                asMember ? TaskView.ForMemberListItem(t) : TaskListItem.From(t), sessions, projects, audience))
            .ToList();
        // «Эту доску видят: …» (решение 64, та же точка правды, что у ChildSubjectsController.Viewers):
        // имена кураторов живого профиля ребёнка. Поле негде нести в списке задач, поэтому ответ
        // ребёнка — обёртка { tasks, viewers }; взрослый ответ остаётся списком без изменений.
        if (ChildSubjectAccess.IsChild(HttpContext, UserId))
        {
            if (!ChildSubjectAccess.IsOwnSubjectProject(project, UserId)) return ChildSubjectAccess.NotOwnSubject("Задачи");
            return Ok(new { tasks = items, viewers = ChildTaskScope.CuratorNames(users, UserId) });
        }
        return Ok(items);
    }

    // Задача в общий проект (F2-T1, разрез §2.1 «править задачи» — владелец и редактор): право
    // WriteContent, то же, что у остального записывания задач проекта; читатель — 403
    // project_scope («нет права на запись», форма ProjectScopeAttribute), посторонний — 404.
    // Право Write участнику остаётся закрытым (замок ProjectAccessService не открыт).
    // Б20d (разрез §14.4): ребёнок создаёт задачи только себе и только в своём проекте-предмете;
    // запрещённые поля (персона/исполнитель/фича/план/дерево) — 400 до любой записи.
    // Запись задачи: DenyAll-ребёнку закрыта гейтом до тела ([ChildRequiresProfile], ADR-041 ред. 9).
    [ChildAllowed]
    [ChildRequiresProfile]
    [HttpPost]
    [ProjectScope(Right = ProjectRight.WriteContent)]
    public async Task<IActionResult> Create(string projectId, [FromBody] CreateTaskRequest req)
    {
        var project = OwnProject(projectId);
        if (project is null) return NotFound();
        var isChild = ChildSubjectAccess.IsChild(HttpContext, UserId);
        if (isChild)
        {
            if (!ChildSubjectAccess.IsOwnSubjectProject(project, UserId)) return ChildSubjectAccess.NotOwnSubject("Задачи");
            if (ChildTaskScope.CreateDenied(req) is { } deniedField) return ChildTaskScope.FieldDenied(deniedField);
        }
        // Арендатор проекта — ключ записи его задач (F2-T1): тот же источник, что у
        // RequestScope.TenantOwnerId, который разрешил [ProjectScope] до действия.
        var tenantId = project.OwnerId!;
        if (string.IsNullOrWhiteSpace(req.Title))
            return BadRequest(new { error = "Название задачи не может быть пустым" });
        if (!ModelTiers.IsValidWireValue(req.ModelTier))
            return BadRequest(new { error = ModelTiers.WireError });

        // Приватный чат не привязывается к фиче (S2d-7b-2)
        if (FeatureChatDoor.DenyPrivateForHeader(sessions,
                Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault(), FeatureChatDoor.CreateTarget(req.FeatureId, req.Role)) is { } privateChat)
            return Conflict(new { error = privateChat, code = FeatureChatDoor.PrivateChatCode });
        // Чат, ведущий фичу, не заводит задачи чужой фичи (правило FeatureChatBinding)
        if (FeatureChatDoor.DenyForHeader(sessions, tasks, UserId,
                Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault(), FeatureChatDoor.CreateTarget(req.FeatureId, req.Role)) is { } bound)
            return Conflict(new { error = bound, code = FeatureChatDoor.DeniedCode });

        // Фичевые поля при создании — тот же предикат, что на двери правки (F2-M2, возврат
        // финала db216f32): дверь WriteContent открыта редактору, но она не отдаёт ему ведение
        // фичи арендатора — роль/фичу/план/связь с ревью создаёт только владелец. Актор —
        // вызывающий, запись ляжет под арендатором (tenantId — ключ, не автор). Отказ до любой
        // записи. Обычная задача (без фичевых полей) — создаётся как раньше.
        if (FeatureOwnerGate.DeniedForCreate(access, UserId, tenantId, projectId, req) is { } featureDenied)
            return StatusCode(StatusCodes.Status403Forbidden,
                new { error = featureDenied, code = FeatureOwnerGate.ErrorCode });

        // Колонка доски → статус выводим из её категории
        var cat = BoardColumnHelper.Category(project, req.ColumnId);
        if (cat is not null) req = req with { Status = cat };
        // Полный объект колонки — для гейта DefectRules.EnsureNotClosedAtCreate:
        // дефект в Todo с columnId="done" не должен пройти мимо правила только потому,
        // что клиент не привёл Status в соответствие с категорией колонки.
        var targetColumn = project?.BoardColumns?.FirstOrDefault(c => c.Id == req.ColumnId);

        // Персона-исполнитель (W3-B7, разрез §3.2 «TasksController»): допуск — ResolvePersona
        // по праву Read (одна точка «персона → область», И-1), валидация — с ключом арендатора
        // проекта задачи (И-2), а не вызывающего: редактор общего проекта поручает задачу его
        // проектной персоне, а личная (глобальная, сферная) персона владельца ему недоступна.
        // Агентский путь (TasksToolset) ключует context.OwnerId — REST сходится с ним.
        if (!string.IsNullOrEmpty(req.PersonaId) && TaskPersonaGate.Denied(access, personas, bindings,
                spheres, UserId, req.PersonaId, projectId, tenantId) is { } personaError)
            return BadRequest(new { error = personaError });

        // Персона-постановщик (происхождение): тот же допуск и тот же ключ
        if (!string.IsNullOrEmpty(req.CreatedByPersonaId) && TaskPersonaGate.Denied(access, personas, bindings,
                spheres, UserId, req.CreatedByPersonaId, projectId, tenantId) is { } creatorError)
            return BadRequest(new { error = creatorError });

        TaskItem task;
        try
        {
            // Явный признак происхождения (S2b-1, доработка): признак ставит сервер, а не тело
            // запроса. Эндпоинт — человеческий путь только под пользовательским токеном: под
            // сервисным (typ=svc — Node mcp/tasks-server) он агентский, тот же признак, что у
            // гарда Update ниже по файлу: самоснятие шага (withdrawn при рождении) этому пути
            // доступно только с причиной (FS-XT3, находка 1 ревью 495d9c83). Агентские и
            // серверные внутренние пути (тулсет задач, волна, merge, сборка архитектора) зовут
            // TaskManager напрямую.
            // Ключ записи — арендатор проекта (Project.OwnerId, тот же источник, что у
            // RequestScope.TenantOwnerId в [ProjectScope]), автор — вызывающий (F2-T1): задача
            // участника общего проекта лежит под тем же ключом, что задачи владельца («ключ
            // записи проектной задачи» в TaskManager.Update), иначе она уедет из календаря и
            // выдачи арендатора; CreatedByUserId — тот, кто её поставил, по нему решается
            // удаление. Для владельца проекта оба id совпадают — прежний путь.
            task = tasks.Create(projectId, tenantId,
                req with { CreatedByHuman = !IsServiceToken, CreatedByActorUserId = UserId, SourceSessionId = null }, targetColumn);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }
        // Событие доски: адресат полной карточки — владелец записи (не тот, кто нажал кнопку):
        // группе проекта идёт проекция участника, арендатору — полная (ISessionBroadcaster.ToTaskBoard).
        await broadcaster.ToTaskBoard(task.OwnerId!, task.ProjectId, new TaskChangedMessage("created", task), sessions, projects);
        // B4b (разрез workflow §5 «Запуск»): создание эпика запускает подбор маршрута фоном.
        // Best-effort: сбой не роняет создание и не оставляет в фоне необработанного исключения.
        EpicWorkflowRecommend.Start(workflowRecommender, tasks, broadcaster, sessions, projects, log, task);
        // Ответ записи — копия с маской чужих приватных чатов (S2d-4i), та же форма, что в GET-пути.
        // Проектная задача лежит под арендатором (TaskManager), а её чат-источник может быть
        // приватным чатом участника: ни id, ни название этого чата в ответ не идут. Запись стора не правится.
        // Состав полей — по владению записью, как в пути чтения (S2c-9): открытая редактору
        // дверь записи не должна отдавать ему то, чего ему не отдаёт GET.
        // Б20d (критерий c1): детское создание — 201 Created с тем же телом: контракт детской
        // доски новый (форма ответа тоже отличается), статус REST-корректен созданию. Взрослый
        // путь не тронут (200, существующие тесты).
        var masked = TaskView.MaskForeignChats(TaskView.ForWrite(task, UserId),
            sessions, projects, ChatAudience.Viewer(UserId));
        // Created(uri, value) требует uri действия — у этой ручки его нет, статус ставится напрямую
        return isChild ? StatusCode(StatusCodes.Status201Created, masked) : Ok(masked);
    }
}

// Задачи пользователя без привязки к конкретному проекту: календарь + операции по id
[ProjectCapability(ProjectCapabilityArea.Platform)]
[ApiController]
[Authorize]
[Route("api/tasks")]
[SubsystemUsage("tasks")]
public class TasksController(
    TaskManager tasks, ISessionBroadcaster broadcaster, TaskAiService ai, ProjectManager projects,
    PersonaManager personas, TaskExecutionService executor,
    PersonaBindingsService bindings, SessionManager sessions, ISphereDirectory spheres,
    // Подсистема Notes отключаемая: null — обратная запись чекбокса в заметку-источник
    // тихо пропускается (SyncTaskToNoteAsync ниже, флаг notes-task-sync и так no-op
    // для задач не из заметки).
    INoteTaskSync? noteSync = null,
    // Агрегат фичи (режим «Исполнение фичи»): null, когда подсистема Tasks выключена
    // гейтом Subsystems:tasks:Enabled — тогда GET /features отвечает честным 503, а не 500
    // (правило отключаемости, ADR-014; образец — AgentDownloadsController).
    FeatureProjector? features = null,
    // Git-вертикаль (опционально, как в SessionManager): гард мержа проверяет, что worktree
    // фичи числится в `git worktree list` проекта (тот же предикат, что AttachWorktreeAsync).
    // null — подсистема Git выключена → мерж fail-closed (иначе исполнитель стартует в корне).
    GitService? git = null,
    // Б5b (минор 4): боевой резолвер модели исполнителя (ModelAssignmentResolver.ExecutorModel) —
    // та же модель, что реально едет в чат (матрицы персоны, дефолт места «исполнитель» = Strong,
    // явная модель персоны). null — подсистема Llm выключена → «Авто» без разворота (не 500).
    ModelAssignmentResolver? assignments = null,
    // Б5b: журнал событий фичи (волна 3): точный режим stats.timeline (work/waiting/error/idle)
    // и модели breakdown из журнала. null — подсистема Tasks выключена (как features) →
    // stats.source=approx, не 500.
    FeatureJournalStore? journal = null,
    // Б-mk-b: каталог макетов фичи (Docs): null — подсистема Docs выключена → mockups: []
    // (без флага, не 500). Склейка в GetFeature, не в FeatureProjector (ADR-031 «Макеты фичи»).
    MockupCatalog? catalog = null,
    // Б9b: шов расхода фичи (Core, ISpendFeatureReader): null — подсистема Spend выключена
    // (гейт Subsystems:spend:Enabled) → stats.spend = null, не 500 (решение Андрея 20.10).
    // Вертикаль Tasks Spend не видит напрямую — только через этот шов (SubsystemBoundaryTests).
    ISpendFeatureReader? spend = null,
    // NC-P1b: запуск предгейта шага; null (тесты без DI) — ручка честно отвечает 503
    TaskPregateService? pregate = null,
    // W4-ANB (разрез §4): авторезюме фичи по кнопке. null — подсистема Tasks выключена
    // (гейт тот же, что у features) → честный 503, не 500 (ADR-014).
    FeatureSummaryService? summary = null,
    // Очередь фич (волна 6): пересчёт очереди проекта после постановки/снятия удержания.
    // null — подсистема Tasks выключена (тот же гейт, что у features) → пересчёта нет.
    FeatureQueueService? queue = null,
    // Явный резолв доступа к проекту из тела/запроса ([ProjectScope] такого id не видит);
    // null — fail-closed (проект недоступен)
    IProjectAccess? access = null,
    // Выдача «моих задач» (S2b-3a): личные и свои + назначенные мне в общих проектах.
    // null — подсистема Tasks выключена: фолбэк на собственные задачи (GetByOwner).
    MyTasksQuery? myTasks = null,
    // Лимит слотов очереди для brief.queueStartEstimate (FeatureQueuePolicy.Limit): тот же ключ, что у снятия очереди.
    IConfiguration? config = null,
    // FS-B3b: локатор деревьев проекта (единая точка резолвинга относительных путей по worktree,
    // как в FilesController): exists/branch файлов макета считаются им по main и всем worktree
    // проекта. null — прямая сборка без DI (тесты): exists остаётся таким, как его посчитали
    // каталог и слияние W4-5 (прежнее поведение), без 500.
    ProjectTreeLocator? locator = null,
    // D1a: экран этапа (артефакты, вход и транскрипт, ревью). null — подсистема Tasks выключена → 503
    StageScreenService? stage = null,
    // B4b (разрез workflow §5 «Запуск»): фоновый подбор маршрута при создании эпика. null —
    // подбора нет (прямая сборка без DI в тестах); в боевом хосте его регистрирует tasks.
    WorkflowRecommender? workflowRecommender = null,
    // Лог нужен только отказу фона (сам сбой модели логирует рекомендатель): null — без лога.
    ILogger<TasksController>? log = null,
    // B04: доставка ответа человека в чат исполнителя. null — ответ только записывается и снимает ожидание
    ISessionMessageSender? messageSender = null,
    // Внутренний REST-адаптер stdio-ветки (B4): регистрируется подсистемой tasks — null
    // (подсистема выключена/прямая сборка тестов) — честный 503, не 500
    FeatureStartService? featureStarts = null,
    // Б1 «Имя ключевого чата = название фичи»: подтверждённое переименование эпика из чата.
    // null (прямая сборка тестов без DI) — ручка отвечает честным 503, как остальные
    // отключаемые швы этого контроллера.
    FeatureChatNaming? featureNaming = null) : ControllerBase
{
    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;

    // Признак сервисного токена (W4-HOLD-B2): тот же claim-литерал, что в PluginBridgeController
    // (MapInboundClaims=false оставляет raw-имена). Удержание фичи ставит только человек —
    // сервисный токен (MCP-обвязка) на ручках hold/clear отказывается 403.
    private const string TokenKindClaim = "typ";
    private const string ServiceTokenKind = "svc";
    private bool IsServiceToken => User.FindFirstValue(TokenKindClaim) == ServiceTokenKind;

    // Проект генерации: только свой; чужой/несуществующий → личный контекст
    private string? OwnProjectId(string? projectId) =>
        projectId is not null && CanUseProject(projectId) ? projectId : null;

    // Доступ вызывающего к проекту, названному в теле/запросе (в S0 — только владелец)
    private bool CanUseProject(string projectId) =>
        access?.Resolve(UserId, projectId, ProjectRight.Read) is not null && projects.GetById(projectId) is not null;

    // Двери записи задач (F2-T1, разрез §2.1: «править … задачи» — владелец ✓, редактор ✓,
    // читатель —). Право решает IProjectAccess по проекту задачи: WriteContent (правка, статус,
    // колонка, подзадачи, порядок) и RunTurn (запуск исполнителя — он у редактора открыт с
    // S2a-10). Своя запись — личная или своего проекта — как раньше, по владению: право не
    // спрашивается, рубильник и флаг «Общих проектов» её не касаются. Чужая личная — 404.
    // Видимому без права — 403 той же формы и тем же кодом, что у [ProjectScope]
    // (ProjectScopeAttribute.cs:87-97), невидимому — 404: решение о праве идёт ПОСЛЕ проверки
    // видимости (тот же порядок, что TurnRightExtensions.Deny).
    private IActionResult? TaskActionDenied(TaskItem? task, ProjectRight right)
    {
        if (task is null || task.OwnerId == UserId) return null;
        if (task.ProjectId is not { } pid) return new NotFoundResult();
        if (access?.Resolve(UserId, pid, right) is not null) return null;
        if (access?.Resolve(UserId, pid, ProjectRight.Read) is null) return new NotFoundResult();
        return StatusCode(StatusCodes.Status403Forbidden, new
        {
            error = right == ProjectRight.RunTurn ? "Нет права вести ход" : "Нет права на запись",
            code = ProjectScopeAttribute.ErrorCode,
        });
    }

    // Удаление задачи (F2-T1, по образцу чатов — вопрос 2 макета, рекомендация Александра):
    // её автор (CreatedByUserId) или её владелец. Порядок: сначала право — читателю остаёт
    // 403 project_scope (права нет до авторства), невидимому — 404; затем авторство —
    // редактору на чужой задаче 403 not_task_author с причиной (по коду фронт выключает
    // кнопку). Автор неизвестен (старые и серверные записи, CreatedByUserId == null) — автором
    // не считается: тот же fail-closed, что у DenyTurnAuthor и ChatAuthorGate.
    private IActionResult? TaskDeleteDenied(TaskItem? task)
    {
        if (TaskActionDenied(task, ProjectRight.WriteContent) is { } denied) return denied;
        if (task is null || task.OwnerId == UserId) return null;
        return task.CreatedByUserId == UserId ? null : TaskAuthorGate.Denied();
    }

    // Сгенерировать описание задачи (Claude): по названию + контекст проекта (личная — только название)
    [HttpPost("ai/description")]
    public async Task<IActionResult> GenerateDescription([FromBody] GenerateDescriptionRequest req, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(req.Title))
            return BadRequest(new { error = "Нужно название задачи" });
        try
        {
            var description = await ai.GenerateDescriptionAsync(UserId, req.Title.Trim(), OwnProjectId(req.ProjectId), ct);
            return Ok(new { description });
        }
        catch (InvalidOperationException ex) { return StatusCode(502, new { error = ex.Message }); }
    }

    // Сгенерировать подзадачи (Claude) по названию и описанию
    [HttpPost("ai/subtasks")]
    public async Task<IActionResult> GenerateSubtasks([FromBody] GenerateSubtasksRequest req, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(req.Title))
            return BadRequest(new { error = "Нужно название задачи" });
        try
        {
            var subtasks = await ai.GenerateSubtasksAsync(
                UserId, req.Title.Trim(), req.Description ?? "", OwnProjectId(req.ProjectId), ct);
            return Ok(new { subtasks });
        }
        catch (InvalidOperationException ex) { return StatusCode(502, new { error = ex.Message }); }
    }

    // Классификация (локальная модель): приоритет + метки по названию/описанию
    [HttpPost("ai/classify")]
    public async Task<IActionResult> Classify([FromBody] ClassifyTaskRequest req, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(req.Title))
            return BadRequest(new { error = "Нужно название задачи" });
        var existing = tasks.GetByOwner(UserId).SelectMany(t => t.Labels)
            .Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        try
        {
            var r = await ai.ClassifyAsync(UserId, req.Title.Trim(), req.Description, existing, OwnProjectId(req.ProjectId), ct);
            return Ok(new { priority = r.Priority, labels = r.Labels });
        }
        catch (InvalidOperationException ex) { return StatusCode(502, new { error = ex.Message }); }
    }

    // Нормализация заголовка (чистка голосового ввода) → аккуратный title + подсказка срока
    [HttpPost("ai/normalize-title")]
    public async Task<IActionResult> NormalizeTitle([FromBody] NormalizeTitleRequest req, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(req.Title))
            return BadRequest(new { error = "Нужен текст заголовка" });
        try
        {
            // projectId (B5, фича «Запрещённые провайдеры в локальных проектах») — проект задачи
            // у вызывающего есть: по нему раннер пропускает шаг запрещённого провайдера в
            // локальном проекте; чужой/несуществующий → null, поведение как до фичи.
            var r = await ai.NormalizeTitleAsync(UserId, req.Title, ct, OwnProjectId(req.ProjectId));
            return Ok(new { title = r.Title, dueHint = r.DueHint });
        }
        catch (InvalidOperationException ex) { return StatusCode(502, new { error = ex.Message }); }
    }

    // Поиск дубля среди существующих задач владельца (предфильтр по ключевым словам + модель)
    [HttpPost("ai/find-duplicate")]
    public async Task<IActionResult> FindDuplicate([FromBody] FindDuplicateRequest req, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(req.Title))
            return BadRequest(new { error = "Нужно название задачи" });
        var projectId = OwnProjectId(req.ProjectId);
        // Ключевые слова нового заголовка (≥4 букв) для дешёвого предотбора кандидатов
        var words = System.Text.RegularExpressions.Regex.Matches(req.Title.ToLowerInvariant(), @"\p{L}{4,}")
            .Select(m => m.Value).ToHashSet();
        var candidates = tasks.GetByOwner(UserId)
            .Where(t => t.ProjectId == projectId && !string.IsNullOrWhiteSpace(t.Title))
            .Where(t => words.Count == 0 || words.Any(w => t.Title.ToLowerInvariant().Contains(w)))
            .Take(20).Select(t => (t.Id, t.Title)).ToList();
        try
        {
            // projectId — проект задачи: B5, по нему раннер пропускает запрещённого провайдера
            var r = await ai.FindDuplicateAsync(UserId, req.Title.Trim(), req.Description, candidates, ct,
                projectId: projectId);
            return Ok(new { duplicateId = r.Id, reason = r.Reason });
        }
        catch (InvalidOperationException ex) { return StatusCode(502, new { error = ex.Message }); }
    }

    // Личная задача — без привязки к проекту
    [HttpPost]
    public async Task<IActionResult> Create([FromBody] JsonElement body)
    {
        // projectId в wire-формате CreateTaskRequest отсутствует, но клиент может прислать
        // его в теле — нужно для резолва кастомной колонки (гейт дефекта по категории).
        // Парсим руками, чтобы не расширять публичный record, который живёт в TaskManager.
        string? bodyProjectId = body.TryGetProperty("projectId", out var pid)
            && pid.ValueKind == JsonValueKind.String
            ? pid.GetString()
            : null;

        var req = JsonSerializer.Deserialize<CreateTaskRequest>(body.GetRawText(),
            TaskCreateJson.Options);
        if (req is null)
            return BadRequest(new { error = "Некорректное тело запроса" });

        if (string.IsNullOrWhiteSpace(req.Title))
            return BadRequest(new { error = "Название задачи не может быть пустым" });
        if (!ModelTiers.IsValidWireValue(req.ModelTier))
            return BadRequest(new { error = ModelTiers.WireError });

        // Приватный чат не привязывается к фиче (S2d-7b-2)
        if (FeatureChatDoor.DenyPrivateForHeader(sessions,
                Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault(), FeatureChatDoor.CreateTarget(req.FeatureId, req.Role)) is { } privateChat)
            return Conflict(new { error = privateChat, code = FeatureChatDoor.PrivateChatCode });
        // Чат, ведущий фичу, не заводит задачи чужой фичи (правило FeatureChatBinding)
        if (FeatureChatDoor.DenyForHeader(sessions, tasks, UserId,
                Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault(), FeatureChatDoor.CreateTarget(req.FeatureId, req.Role)) is { } bound)
            return Conflict(new { error = bound, code = FeatureChatDoor.DeniedCode });

        // Проект из тела (если он свой) — для резолва кастомной колонки. Чужой проект
        // игнорируем: личный эндпоинт не должен подменять статус по чужой доске. Право на
        // чужую доску — WriteContent (F2-T1), не чтение: читателю общего проекта её колонки
        // не управляют его личной задачей.
        var project = bodyProjectId is not null
            && access?.Resolve(UserId, bodyProjectId, ProjectRight.WriteContent) is not null
            ? projects.GetById(bodyProjectId)
            : null;

        // Колонка доски → статус из категории. У личных — только дефолтные колонки,
        // а также кастомные колонки проекта из тела (если projectId свой).
        var cat = BoardColumnHelper.Category(project, req.ColumnId);
        if (cat is not null) req = req with { Status = cat };
        // Полный объект колонки — для гейта DefectRules.EnsureNotClosedAtCreate: дефект
        // в Todo с columnId="done" не должен пройти мимо правила только потому, что
        // клиент не привёл Status в соответствие с категорией колонки.
        var targetColumn = project?.BoardColumns?.FirstOrDefault(c => c.Id == req.ColumnId);

        // Персона-исполнитель: та же точка допуска, что у проектной ручки; ключ — сам
        // вызывающий: для личной задачи он и есть арендатор. Своя глобальная персона — как
        // прежде; чужая и проектная — отказ (проектная персона личную задачу не берёт).
        if (!string.IsNullOrEmpty(req.PersonaId) && TaskPersonaGate.Denied(access, personas, bindings,
                spheres, UserId, req.PersonaId, taskProjectId: null, tenantId: UserId) is { } personaError)
            return BadRequest(new { error = personaError });

        // Персона-постановщик (происхождение): та же валидация, что у исполнителя
        if (!string.IsNullOrEmpty(req.CreatedByPersonaId) && TaskPersonaGate.Denied(access, personas, bindings,
                spheres, UserId, req.CreatedByPersonaId, taskProjectId: null, tenantId: UserId) is { } creatorError)
            return BadRequest(new { error = creatorError });

        TaskItem task;
        try
        {
            // Личная задача — проект не сохраняем в TaskItem, но колонку прокидываем
            // через TaskManager.Create для гейта DefectRules (review-гейт у личных
            // задач не действует: targetColumn приходит из BoardColumns ПРОЕКТА, а у
            // личной задачи projectId == null ⇒ project == null ⇒ targetColumn всегда null,
            // гейт EnsureReproOnReview no-op). Внутренние пути (NoteTaskSyncService/
            // TeamWaveService) могут слать personal-карточки в review-колонку своих
            // проектов через bodyProjectId — это не «личная» задача в смысле обхода,
            // обычный кейс гейта.
            // Явный признак происхождения (S2b-1, доработка): человеческий путь — только под
            // пользовательским токеном, как в проектной ветке Create выше; под сервисным
            // (Node mcp/tasks-server) эндпоинт агентский (FS-XT3, находка 1 ревью 495d9c83).
            task = tasks.Create(null, UserId, req with { CreatedByHuman = !IsServiceToken, CreatedByActorUserId = null, SourceSessionId = null }, targetColumn);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }
        await broadcaster.ToTaskBoard(UserId, task.ProjectId, new TaskChangedMessage("created", task), sessions, projects);
        // B4b (разрез workflow §5 «Запуск»): создание эпика запускает подбор маршрута фоном.
        // Best-effort: сбой не роняет создание и не оставляет в фоне необработанного исключения.
        EpicWorkflowRecommend.Start(workflowRecommender, tasks, broadcaster, sessions, projects, log, task);
        // Та же маска ответа записи, что в проектной ветке Create и в GET-путе (S2d-4i):
        // чат-источник из тела — id чата, и он может быть приватным чатом другого человека.
        return Ok(TaskView.MaskForeignChats(TaskView.CopyOf(task), sessions, projects, ChatAudience.Viewer(UserId)));
    }

    // Все задачи пользователя (календарь, MCP): диапазон по сроку, поиск и фильтры.
    // personal=true — только личные (вне проекта); projectId — только задачи проекта;
    // personaId — только задачи, порученные конкретной персоне-исполнителю.
    [HttpGet]
    public IActionResult GetAll(
        [FromQuery] string? from = null, [FromQuery] string? to = null,
        [FromQuery] string? q = null, [FromQuery] string? status = null,
        [FromQuery] string? priority = null, [FromQuery] string? assignee = null,
        [FromQuery] string? projectId = null, [FromQuery] bool personal = false,
        [FromQuery] string? personaId = null, [FromQuery] int? doneDays = null)
    {
        var result = (myTasks?.ForUser(UserId) ?? tasks.GetByOwner(UserId)).AsEnumerable();
        // doneDays задан — закрытые только за N дней по CompletedAt (границу включаем); не задан — все
        if (doneDays is { } dd)
        {
            var border = DateTime.UtcNow.AddDays(-Math.Max(dd, 0));
            result = result.Where(t => t.Status != TaskItemStatus.Done || (dd > 0 && t.CompletedAt is { } c && c >= border));
        }
        // Строковое сравнение корректно для ISO-дат YYYY-MM-DD
        if (from is not null)
            result = result.Where(t => t.DueDate is not null && string.Compare(t.DueDate, from, StringComparison.Ordinal) >= 0);
        if (to is not null)
            result = result.Where(t => t.DueDate is not null && string.Compare(t.DueDate, to, StringComparison.Ordinal) <= 0);
        if (personal)
            result = result.Where(t => t.ProjectId is null);
        else if (!string.IsNullOrEmpty(projectId))
            result = result.Where(t => t.ProjectId == projectId);
        if (status is not null && Enum.TryParse<TaskItemStatus>(status, true, out var s))
            result = result.Where(t => t.Status == s);
        if (priority is not null && Enum.TryParse<TaskItemPriority>(priority, true, out var p))
            result = result.Where(t => t.Priority == p);
        if (assignee is not null && Enum.TryParse<TaskItemAssignee>(assignee, true, out var a))
            result = result.Where(t => t.Assignee == a);
        if (!string.IsNullOrEmpty(personaId))
            result = result.Where(t => t.PersonaId == personaId);
        if (!string.IsNullOrWhiteSpace(q))
            result = result.Where(t =>
                t.Title.Contains(q, StringComparison.OrdinalIgnoreCase) ||
                t.Description.Contains(q, StringComparison.OrdinalIgnoreCase) ||
                t.Labels.Any(l => l.Contains(q, StringComparison.OrdinalIgnoreCase)));
        // Фильтры (в т.ч. q по полному описанию) отработали на полных задачах; наружу уходит
        // облегчённый элемент: без Description/ResultMarkdown (на проде это ~80% веса ответа).
        // Полная карточка — GET /api/tasks/{taskId}.
        // S2c-9: задачи общих проектов, не принадлежащие вызывающему, — через единую проекцию
        // участника TaskView (те же поля, что в его карточке, минус тяжёлый текст; id личной заметки
        // владельца закрыт). MyTasksQuery уже отобрал их по праву Read — сверка «своя ли задача»
        // выбирает форму ответа, ключом хранилищ не служит.
        // Маска чужих приватных чатов (S2d-4b) — и своих задач тоже: владелец не видит чат,
        // приватный другому участнику его проекта.
        var audience = ChatAudience.Viewer(UserId);
        return Ok(result.Select(t => TaskView.MaskForeignChats(
            t.OwnerId == UserId ? TaskListItem.From(t) : TaskView.ForMemberListItem(t), sessions, projects, audience)).ToList());
    }

    [HttpGet("{taskId}")]
    public IActionResult GetById(string taskId)
    {
        var task = tasks.GetById(taskId);
        if (task is null) return NotFound();
        // Владелец (арендатор) — полная карточка, как раньше (тот же состав полей), но копия с
        // маской чужих приватных чатов (S2d-4b): их не видит и владелец проекта.
        if (task.OwnerId == UserId)
            return Ok(TaskView.MaskForeignChats(TaskView.CopyOf(task), sessions, projects, ChatAudience.Viewer(UserId)));
        // S2c-9 (решение Андрея 01.11): участник общего проекта с правом Read (редактор и читатель)
        // читает полную карточку через единую проекцию TaskView (тот же состав полей, что в списке,
        // плюс Description/ResultMarkdown). Членство и флаг «Общие проекты» решает только
        // IProjectAccess.Resolve; ключ хранилища не меняется — задача лежит у арендатора.
        if (task.ProjectId is { } pid && access?.Resolve(UserId, pid, ProjectRight.Read) is not null)
            return Ok(TaskView.MaskForeignChats(TaskView.ForMember(task), sessions, projects, ChatAudience.Viewer(UserId)));
        // Посторонний, отозванный, выключенный флаг, личная задача владельца — всегда 404:
        // «нет» и «чужое» не различаем.
        return NotFound();
    }

    // Экран этапа задачи фичи (D1a): три блока — артефакты, вход и транскрипт, ревью; metrics
    // зарезервирован под D1b (null). Только чтение. Чужая/несуществующая/не-фичевая задача — один 404
    [HttpGet("{taskId}/stage")]
    public IActionResult GetStage(string taskId)
    {
        if (stage is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        var result = stage.Build(taskId, UserId);
        return result.Outcome == StageOutcome.Ok ? Ok(result.Value) : NotFound(new { error = "Задача не найдена" });
    }

    // Ответ человека на открытый вопрос этапа (B04). Только человек: сервисный токен — 403. Снимает
    // ожидание, пишет ответ в журнал и пересылает его исполнителю в чат задачи (если чат привязан)
    public record StageAnswerRequest(string? Text);

    [HttpPost("{taskId}/stage/questions/{questionId}/answer")]
    public async Task<IActionResult> AnswerStageQuestion(string taskId, string questionId, [FromBody] StageAnswerRequest? req)
    {
        if (IsServiceToken)
            return StatusCode(403, new { error = "На вопрос этапа отвечает только человек" });
        if (stage is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        var task = tasks.GetById(taskId);
        if (task is not null && TaskActionDenied(task, ProjectRight.RunTurn) is { } denied) return denied;
        var result = stage.AnswerQuestion(taskId, questionId, req?.Text, UserId);
        switch (result.Outcome)
        {
            case StageOutcome.BadRequest: return BadRequest(new { error = result.Error });
            case StageOutcome.Conflict: return Conflict(new { error = result.Error });
            case StageOutcome.Ok: break;
            default: return NotFound(new { error = "Вопрос не найден" });
        }
        var answered = result.Value!;
        // Доставка и рассылка — после записи: их сбой ответ не отменяет
        try
        {
            if (messageSender is not null && answered.Task.LinkedSessionId is { Length: > 0 } sessionId)
                await messageSender.SendOrEnqueueAsync(sessionId, answered.Question.Answer!.Text, senderUserId: UserId);
        }
        catch (Exception ex) { log?.LogWarning(ex, "Ответ на вопрос этапа {Task}: не доставлен в чат", taskId); }
        return Ok(answered.Question);
    }

    // Дифф одного коммита из списка этапа с потолком размера (truncated = true — обрезан). sha вне
    // белого списка [0-9a-f]{7,40} — 400; не из списка этапа — 404
    [HttpGet("{taskId}/stage/commits/{sha}/diff")]
    public IActionResult GetStageCommitDiff(string taskId, string sha)
    {
        if (stage is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        var result = stage.BuildDiff(taskId, sha, UserId);
        return result.Outcome switch
        {
            StageOutcome.Ok => Ok(result.Value),
            StageOutcome.BadRequest => BadRequest(new { error = result.Error }),
            _ => NotFound(new { error = "Коммит не найден" }),
        };
    }

    // Дифф файла этапа между версиями (B06): from/to — номера версий файла или all (по умолчанию all)
    [HttpGet("{taskId}/stage/files/diff")]
    public IActionResult GetStageFileDiff(string taskId, [FromQuery] string? path, [FromQuery] string? from, [FromQuery] string? to)
    {
        if (stage is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        var result = stage.BuildFileDiff(taskId, path, from, to, UserId);
        return result.Outcome switch
        {
            StageOutcome.Ok => Ok(result.Value),
            StageOutcome.BadRequest => BadRequest(new { error = result.Error }),
            _ => NotFound(new { error = "Файл или версия не найдены" }),
        };
    }

    // Б20d (разрез §14.4): ребёнок правит, закрывает и возобновляет только свою задачу (созданную
    // им) и не поднимает её до персоны/исполнителя/фичи/плана/дерева. Чужая задача — 403 до любой
    // записи; уже удалённая — 404 прежним NotFound (тот же порядок, что у TaskDeleteDenied:
    // отсутствие раньше авторства).
    [ChildAllowed]
    [ChildRequiresProfile] // правка задачи: DenyAll-ребёнку закрыта гейтом до тела (ADR-041 ред. 9)
    [HttpPut("{taskId}")]
    public async Task<IActionResult> Update(string taskId, [FromBody] UpdateTaskRequest req)
    {
        var task = tasks.GetById(taskId);
        if (task is null) return NotFound();
        if (ChildSubjectAccess.IsChild(HttpContext, UserId))
        {
            if (!ChildTaskScope.IsOwnTask(task, UserId)) return ChildTaskScope.ForeignTask();
            if (ChildTaskScope.UpdateDenied(req) is { } deniedField) return ChildTaskScope.FieldDenied(deniedField);
        }
        // Правка, статус, колонка (перетаскивание), подзадачи и порядок — право WriteContent
        // по проекту задачи (F2-T1): редактор может, читателю 403, невидимому 404.
        if (TaskActionDenied(task, ProjectRight.WriteContent) is { } denied) return denied;
        // Фичевые поля и жизнь фичи — только владельцу проекта (возврат ревью R-F2-T1): дверь
        // WriteContent открыта редактору, но она не отдаёт ему ведение фичи арендатора. Отказ
        // 403 до любой записи и до валидации тела — при отказе хранимый объект не тронут.
        if (FeatureOwnerGate.Denied(access, UserId, task, req) is { } featureDenied)
            return StatusCode(StatusCodes.Status403Forbidden,
                new { error = featureDenied, code = FeatureOwnerGate.ErrorCode });
        if (!ModelTiers.IsValidWireValue(req.ModelTier))
            return BadRequest(new { error = ModelTiers.WireError });

        // Человеческий REST не принимает id чата из тела: ось «чат-исполнитель» ставит сервер
        // (ExecutorLauncher), иначе приватный чат привязывался бы к фиче мимо двери (S2d-7b-2)
        req = req with { ExecutorLaunchedBySessionId = null };

        // Смена фичи задачи (featureId или превращение в эпик ролью) — та же дверь, что у создания
        if (FeatureChatDoor.DenyPrivateForHeader(sessions,
                Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault(),
                FeatureChatDoor.UpdateTarget(task, req.FeatureId, req.Role)) is { } privateChat)
            return Conflict(new { error = privateChat, code = FeatureChatDoor.PrivateChatCode });
        if (FeatureChatDoor.DenyForHeader(sessions, tasks, UserId,
                Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault(),
                FeatureChatDoor.UpdateTarget(task, req.FeatureId, req.Role)) is { } bound)
            return Conflict(new { error = bound, code = FeatureChatDoor.DeniedCode });

        // Целевой проект для валидации колонки/персоны: текущий, либо новый из req.ProjectId
        // (null в req = не менять; "" = сделать личной; guid = привязать к проекту)
        string? targetProjectId = task.ProjectId;
        if (req.ProjectId is not null)
        {
            targetProjectId = req.ProjectId == "" ? null : req.ProjectId;
            if (targetProjectId is not null && !CanUseProject(targetProjectId))
                return BadRequest(new { error = "Проект не найден или недоступен" });
            // Перенос в другой проект — это запись в него (задача появится на доске и уйдёт в группу
            // проекта): право Write, оно остаётся только у владельца (F2-T1: «остаётся только у
            // владельца … перенос задачи из проекта в личные или в другой проект»). Тот же отказ —
            // на выводе задачи из общего проекта в личные: данные уходят из проекта, а не правятся
            // в нём, поэтому это не WriteContent редактора.
            if (targetProjectId is not null && targetProjectId != task.ProjectId
                && access?.Resolve(UserId, targetProjectId, ProjectRight.Write) is null)
                return StatusCode(403, new { error = "Нет права на запись", code = ProjectScopeAttribute.ErrorCode });
            if (targetProjectId is null && task.ProjectId is { } fromPid
                && access?.Resolve(UserId, fromPid, ProjectRight.Write) is null)
                return StatusCode(403, new { error = "Нет права на запись", code = ProjectScopeAttribute.ErrorCode });
        }

        // Колонка доски → статус выводим из её категории (единый источник для MCP/Claude и доски).
        // Категорию берём по целевому проекту — колонка актуальна для него, а не для прежнего.
        var targetProject = targetProjectId is null ? null : projects.GetById(targetProjectId);
        var cat = BoardColumnHelper.Category(targetProject, req.ColumnId);
        if (cat is not null) req = req with { Status = cat };
        // Дефект: карточка попадает в review-колонку → нужны шаги воспроизведения (гейт —
        // TaskManager.EnsureReproOnReview). Колонка должна быть той, в которой карточка
        // ОКАЖЕТСЯ после Update: новая из req.ColumnId либо текущая (когда columnId не
        // менялся — а Review-колонка могла уже стоять). Без текущей колонки гейт не
        // срабатывает на repro:{} для дефекта, уже стоящего в ревью (находка 2 ревью Глеба).
        BoardColumn? effectiveColumn = null;
        if (!string.IsNullOrEmpty(req.ColumnId))
            effectiveColumn = targetProject?.BoardColumns?.FirstOrDefault(c => c.Id == req.ColumnId);
        else if (task.ColumnId is not null && targetProject?.BoardColumns is { } currentColumns)
            effectiveColumn = currentColumns.FirstOrDefault(c => c.Id == task.ColumnId);

        // Человек-исполнитель (S2b-2a): id участника проекта задачи. Членство и роль знает
        // только проект — их проверяет дверь (TaskManager проекта не видит; ту же пару
        // проверок для MCP-двери поставит S2b-2b). Отказ — 400 с машинным кодом контракта
        // (assignee_not_member / reader_not_assignable): по коду фронт решает подсказку.
        // access резолвит УЧАСТНИКА, а не вызывающего: право на это действие у вызывающего
        // уже проверено выше (чужой — 403), здесь вопрос «можно ли этого человека исполнителем».
        // id владельца проекта — не отказ: TaskManager сбрасывает поле (владелец — исполнитель
        // по умолчанию). Личная задача: чужой id — тот же отказ (ей нечего быть участником),
        // свой id допустим и равен «снять» (для правки задачи вызывающий и есть её владелец).
        var tenantOwnerId = targetProject?.OwnerId;
        var assigneeUserId = string.IsNullOrWhiteSpace(req.AssigneeUserId) ? null : req.AssigneeUserId.Trim();
        if (assigneeUserId is not null)
        {
            if (targetProjectId is null)
            {
                if (assigneeUserId != UserId)
                    return BadRequest(new
                    {
                        error = "Личной задаче нельзя назначить исполнителя: у неё нет проекта",
                        code = TaskManager.AssigneeNotMemberCode,
                    });
            }
            else
            {
                var assigneeRole = access?.Resolve(assigneeUserId, targetProjectId, ProjectRight.Read)?.Role;
                if (assigneeRole is null)
                    return BadRequest(new
                    {
                        error = $"«{assigneeUserId}» не участник проекта задачи",
                        code = TaskManager.AssigneeNotMemberCode,
                    });
                if (assigneeRole == ProjectRole.Reader)
                    return BadRequest(new
                    {
                        error = "Читателя нельзя назначить исполнителем: он только смотрит",
                        code = TaskManager.ReaderNotAssignableCode,
                    });
            }
        }

        // Персона-исполнитель: "" = убрать (валидировать нечего), непустая — проверяем.
        // Допуск — ResolvePersona по праву Read, ключ валидации — арендатор целевого проекта
        // (W3-B7, И-2); для личной задачи арендатор — сам вызывающий. Валидация по целевому
        // проекту: проектная персона прежнего проекта в новом недействительна, если не имеет
        // кросс-проектной ProjectTasks-привязки с полным доступом.
        if (!string.IsNullOrEmpty(req.PersonaId) && TaskPersonaGate.Denied(access, personas, bindings,
                spheres, UserId, req.PersonaId, targetProjectId,
                tenantId: targetProject?.OwnerId ?? UserId) is { } personaError)
            return BadRequest(new { error = personaError });

        // Вердикт проверки дефекта: автора и время подставляет сервер из сессии вызова
        // (X-Caller-Session-Id) — клиентские значения игнорируются, это гигиена атрибуции,
        // не защита. null-сессия/персона → проверка человеком (TaskVerification.PersonaId == null)
        if (req.Verification is not null)
        {
            var callerSessionId = Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault();
            var callerPersonaId = callerSessionId is not null ? sessions.GetById(callerSessionId)?.PersonaId : null;
            req = req with
            {
                Verification = new TaskVerification
                {
                    Notes = req.Verification.Notes,
                    VerifiedAt = DateTime.UtcNow,
                    PersonaId = callerPersonaId,
                    // Дефект a7b3b85d: verdict терялся при PUT (MCP tasks_complete его копировал,
                    // REST — нет) — через REST нельзя было закрыть review/qa/final фичи с вердиктом.
                    Verdict = req.Verification.Verdict,
                    ReturnReason = req.Verification.ReturnReason, // санирует TaskManager
                    // Origin из тела не берётся нигде: его ставит только серверный путь снятия
                    // закрытого хвоста (TaskManager.WithdrawMergeTail). Здесь поле не копируется —
                    // тот же порядок, что у VerifiedAt/PersonaId; на MCP-двере его снимает
                    // TaskManager.StripOriginFromBody.
                },
            };
        }

        var wasDone = task.Status == TaskItemStatus.Done;
        // B3: роль ДО правки — снимок, а не чтение после Update: TaskManager правит тот же объект
        // стора, и task.Role после вызова уже новая. По этому снимку решается переход в фичу.
        var roleBefore = task.Role;
        TaskItem updated;
        try
        {
            // Агентский путь ловим по X-Caller-Session-Id: заголовок ставят MCP-серверы
            // (mcp/tasks-server/index.js шлёт его на КАЖДЫЙ вызов), а браузер — никогда.
            // Без этого гард против затирания снятой задачи терялся на stdio-ветке отката
            // (Mcp:HttpTransport=false): tasks_complete идёт сюда обычным PUT, и затирание
            // снова было бы молчаливым (фикс-волна 4 team-blocker-honest). Это не защита от
            // подделки, а разведение путей: подделанный заголовок делает правило строже.
            var isAgentCall = !string.IsNullOrEmpty(
                Request.Headers[DenyOnDelegatedTurnAttribute.CallerHeader].FirstOrDefault());
            // Исполнитель по claim typ=svc (fail-closed, решение Александра 22.10): сервисный токен
            // без валидной сессии-вызывающей (заголовка нет, чужая или несуществующая сессия) — исполнитель;
            // с валидной — исполнитель, только если сессия привязана к ЭТОЙ задаче (Session.TaskId).
            // Пользовательский JWT из логина — человек, критерии менять может. Заголовок в расчёте
            // участвует лишь как указание сессии: его отсутствие правило не смягчает.
            var callerSessionHeader = Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault();
            var callerSession = callerSessionHeader is not null
                && sessions.GetById(callerSessionHeader) is { } cs
                && sessions.ResolveOwnerId(cs) == UserId ? cs : null;
            // Дверь MCP (TasksToolset) строже REST: исполнитель там определяется только по
            // session.TaskId == id, без claim typ=svc (MCP всегда под сервисным токеном). Правила двух
            // дверей обязаны оставаться согласованными: ослабление одной открывает обход через другую.
            var callerIsExecutor =
                User.FindFirstValue(JwtService.TokenKindClaim) == JwtService.ServiceTokenKind
                && (callerSession is null || callerSession.TaskId == taskId);
            // Закрытие и возобновление эпика фичи — только из чата человека. Предикат один для
            // обеих дверей (дефект df85c799) и записан в спинке (FeatureTurnGate, Core): здесь
            // только входы пути — тип токена и сессия-вызывающий. Отказ бросает TaskManager
            // (FeatureCloseDenied/FeatureReopenDenied).
            var denyFeature = FeatureTurnGate.DenyFeature(
                User.FindFirstValue(JwtService.TokenKindClaim) == JwtService.ServiceTokenKind,
                callerSession, callerSessionHeader,
                () => !DelegatedTurnGate.Decide(
                    sessions, UserId, callerSessionHeader, "Закрытие/возобновление фичи",
                    alsoWhenExecutorSuppressed: false).Allowed);
            // Арендатор целевого проекта — ключ записи и «владелец» для назначения на владельца
            // R-P2-2 (критерий c1): сессия-вызывающий нужна для переадресации tasks_complete
            // interview-задачи в RecordInterviewBrief — бриф пишет только ключевой чат фичи
            // (проверка в TaskManager.Update). Прокидывается ПРОВЕРЕННАЯ сессия (callerSession:
            // заголовок — лишь указание, сессия обязана существовать и принадлежать вызывающему),
            // а не сырой заголовок: сырое значение полномочием не считается. Штатный путь
            // stdio→REST (mcp/tasks-server при Mcp:HttpTransport=false) шлёт X-Caller-Session-Id
            // на каждом вызове — сессия резолвится и доходит; вызов без заголовка (браузер)
            // даёт null — переадресация отказывает fail-closed.
            updated = tasks.Update(taskId, req, effectiveColumn, isAgentCall, callerIsExecutor,
                denyFeatureClose: denyFeature, denyFeatureReopen: denyFeature, tenantOwnerId: tenantOwnerId,
                callerSessionId: callerSession?.Id)
                ?? throw new InvalidOperationException("Задача не найдена");
        }
        catch (TaskManager.TaskAssigneeDeniedException ex)
        {
            // Отказ назначения — 400 с машинным кодом (тот же словарь, что у проверок двери выше)
            return BadRequest(new { error = ex.Message, code = ex.Code });
        }
        catch (TaskManager.FeatureCloseDeniedException ex)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { error = ex.Message });
        }
        catch (TaskManager.FeatureReopenDeniedException ex)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { error = ex.Message });
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }
        // Адресат полной карточки — владелец записи (арендатор общего проекта), а не вызывающий:
        // группа проекта получает проекцию участника, арендатор — полную (ToTaskBoard).
        await broadcaster.ToTaskBoard(updated.OwnerId!, updated.ProjectId, new TaskChangedMessage("updated", updated), sessions, projects);

        // B3 (разрез 6c51a42a): правка, превратившая задачу в фичу, получает тот же подбор и
        // авто-выбор, что создание эпика, — только при включённой оси (под OFF этой точки не
        // было, и под OFF она осталась бы прежней). Обычная правка фичи (роль не менялась)
        // ничего не подбирает: create уже сделал своё, повтор не дублируется.
        EpicWorkflowRecommend.StartOnFeatureConversion(workflowRecommender, tasks, broadcaster, sessions, projects, log,
            roleBefore, updated);

        // Завершение экземпляра регулярной задачи → следующий экземпляр серии.
        // Покрывает и UI, и MCP (tasks_complete/tasks_update идут через этот PUT)
        if (!wasDone && updated.Status == TaskItemStatus.Done && updated.Recurrence is not null)
        {
            var next = tasks.SpawnNextOccurrence(updated);
            if (next is not null)
                await broadcaster.ToTaskBoard(next.OwnerId!, next.ProjectId, new TaskChangedMessage("created", next), sessions, projects);
        }

        // Обратная запись в заметку-источник: смена done-состояния ставит/снимает галочку
        // (флаг notes-task-sync; no-op если задача не из заметки)
        if (wasDone != (updated.Status == TaskItemStatus.Done))
            await (noteSync?.SyncTaskToNoteAsync(UserId, updated) ?? Task.CompletedTask);

        // Мироринг MCP (TasksToolset.CompleteResponse): если ревью/проверку/финал фичи
        // закрыли без вердикта, ответ несёт мягкое предупреждение (отдельное поле warning,
        // не notes) — карточка фичи вердикт не покажет, а блокировать закрытие ради UI нельзя.
        // Копия с маской чужих приватных чатов (S2d-4i): PUT — тот же вектор утечки, что закрытый
        // в GET (задача участника лежит у арендатора, её чат-источник — приватный чат участника).
        // Warning считается по хранимым полям (Status/Role/Verification), маска их не трогает.
        // Состав полей — по роли вызывающего, как в GET (S2c-9): открытая редактору дверь
        // записи не должна отдавать ему то, чего ему не отдаёт чтение.
        return WithWarning(TaskView.MaskForeignChats(TaskView.ForWrite(updated, UserId), sessions, projects, ChatAudience.Viewer(UserId)));
    }

    // Карточка + мягкое warning (FeatureVerdict.Warning), если условие сработало. Единый путь
    // сериализации: TaskItem → JsonObject теми же опциями, что MVC (camelCase + string-enum
    // camelCase, relaxed-энкодер против двойного \u-экранирования) — один source of truth,
    // warning (если есть) дописывается на верхнем уровне. Та же форма, что у MCP tasks_complete.
    private ObjectResult WithWarning(TaskItem task)
    {
        var json = JsonNode.Parse(JsonSerializer.Serialize(task, FeatureJsonOptions))!.AsObject();
        if (FeatureVerdict.Warning(task) is { } warning)
            json["warning"] = warning;
        return Ok(json);
    }

    // Опции сериализации TaskItem, совпадающие с MVC (AddJsonOptions: camelCase +
    // JsonStringEnumConverter(CamelCase), FeatureNoteJsonConverter). Relaxed-энкодер: кириллица
    // не уходит в \uXXXX при пред-сериализации, иначе MVC переэкранировал бы её вторично.
    private static readonly JsonSerializerOptions FeatureJsonOptions = new(JsonSerializerDefaults.Web)
    {
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase), new FeatureNoteJsonConverter() },
    };

    // Агрегат фичи (режим «Исполнение фичи», docs/research/turn-plan-feature-mode-cut-2026-10.md):
    // GET /api/tasks/features?sessionId=… — фичи чата (эпик + конвейер) с агрегатом каждой.
    // Без sessionId — все фичи владельца. Выборка и подсчёт — только через FeatureProjector
    // (без второго источника правды); [Authorize] + OwnerId из claim. Подсистема Tasks
    // выключена (features == null) → честный 503, а не 500 (ADR-014).
    [HttpGet("features")]
    public IActionResult GetFeatures([FromQuery] string? sessionId = null)
    {
        if (features is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        // Связь фичи с чатом: эпик через SourceSessionId/ExecutorLaunchedBySessionId (разрез §2:
        // «фича переезжает за оркестратором»). sessionId — id сессии (GUID-строка).
        // Б7: снимок сессий владельца в оба ветвления — исполнители (chatId/chatArchived)
        // одинаковы для features?sessionId= и features/{id} (ProjectFull); fail-closed.
        // Б4: одна и та же функция модели чата (ChatModelResolver) в оба ветвления —
        // modelLabel/modelFull исполнителей одинаковы, что в списке, что на странице.
        var snapshot = SessionSnapshot();
        var resolver = ChatModelResolver();
        var runs = sessionId is null
            ? features.ProjectAll(UserId, snapshot, resolver, PersonaNameOf)
            : features.ProjectForSession(sessionId, UserId, snapshot, resolver, PersonaNameOf);
        return Ok(runs.Select(r => FeatureChatDoor.MaskRunChats(r, sessions, projects, UserId)).ToList());
    }

    // Индекс «чат → фичи» (контракт С0, GET /api/tasks/features/index?projectId=…): [Authorize],
    // владелец из claim, только свои данные (GetByOwner). Сессии владельца — узкий снимок
    // (FeatureIndexSession) из SessionManager: чужие/неизвестные id чатов в снимок не попадают
    // (fail-closed). projectId — только сессии/фичи этого проекта (эпик в проекте ИЛИ собственный
    // чат в проекте); без projectId — все проекты владельца. Подсистема Tasks выключена
    // (features == null) → честный 503, а не 500 (ADR-014, как у GetFeatures).
    [HttpGet("features/index")]
    public IActionResult GetFeaturesIndex([FromQuery] string? projectId = null)
    {
        // 503 — до кэша: выключенная подсистема не читает и не пишет FeatureIndexCache (c5).
        if (features is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });

        // Кэш готовых UTF-8 байтов ответа (D2): ключ — UserId + projectId + ContentRevision
        // задач + hash видимого снимка сессий + timeBucket(≤60 с) + FormatVersion
        // (FeatureIndexCache, там же пояснение каждой составляющей). Смена задач/сессий меняет
        // ключ; зависящие от «сейчас» поля пересчитываются не чаще раза в ведро; межпользовательского
        // кэша нет. Условный GET (ETagJsonResult) — прежний: тег по телу, 304 при совпадении.
        //
        // Публикация без гонки: ревизия ДО построения → снимок сессий → построение+сериализация →
        // перепроверка ревизии ПОСЛЕ. Расхождение — тело построено по меняющемуся стору, в кэш
        // оно не идёт; один повтор с новым ключом; второе расхождение — свежий ответ без кэширования.
        var testHooks = FeatureIndexHooksForRequest;
        for (var attempt = 0; ; attempt++)
        {
            var contentRevision = tasks.ContentRevision;
            var snapshot = SessionSnapshot();
            var key = FeatureIndexCache.KeyOf(UserId, projectId, contentRevision, snapshot, DateTime.UtcNow);
            if (FeatureIndexCache.TryGet(key, out var cached))
                return ETagJsonResult.Bytes(cached);

            var index = features.BuildIndex(UserId, snapshot, projectId);
            // Те же боевые опции, что у ETagJsonResult: кэшированные байты идентичны тем,
            // что ушли бы на wire без кэша (тест побайтовой стабильности прежний).
            var bytes = JsonSerializer.SerializeToUtf8Bytes(index, index.GetType(), MvcJsonOptionsOf());
            testHooks?.AfterBuild?.Invoke(); // тестовый шов (в проде сервис не зарегистрирован → null)
            if (tasks.ContentRevision == contentRevision)
            {
                FeatureIndexCache.Put(key, bytes);
                return ETagJsonResult.Bytes(bytes);
            }
            if (attempt > 0) return ETagJsonResult.Bytes(bytes); // второй пролёт тоже спорил — отдаём без кэша
        }
    }

    // Б1 «Имя ключевого чата = название фичи»: ОДНА подтверждённая команда переименования из
    // чата — {chatId, featureId, expectedTitle, title} (featureId в маршруте). Меняет ровно
    // одну запись эпика и публикует штатное task_changed; Session.Name чата не переписывается
    // (имя для отображения — keyChat строки индекса, источник TaskItem.Title).
    // Отказы — без единой записи: невидимый чат/фича 404; нет права записи в чат или эпик 403
    // project_scope; чат не ключевой/общий 409 feature_chat_not_bound; исходное имя не совпало
    // 409 feature_title_conflict (один победитель из двух одновременных команд); пустое/длинное
    // название 400 invalid_feature_title. Сервис выключен (прямая сборка) — 503.
    [HttpPut("features/{featureId}/title")]
    public async Task<IActionResult> RenameFeatureTitle(string featureId, [FromBody] FeatureTitleRenameRequest? req)
    {
        if (featureNaming is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        if (!FeatureIdPattern.IsMatch(featureId))
            return NotFound(new { error = "Фича не найдена" });
        if (req is null)
            return BadRequest(new { error = "Не передано тело команды", code = FeatureChatNaming.InvalidTitleCode });
        var result = await featureNaming.RenameFromChatAsync(UserId, featureId,
            new FeatureChatNaming.RenameRequest(req.ChatId, req.ExpectedTitle, req.Title));
        return result.Outcome switch
        {
            FeatureChatNaming.RenameOutcome.Renamed => Ok(new
            {
                featureId,
                chatId = result.Binding!.ChatId,
                title = result.Epic!.Title,
                keyChat = result.Binding,
                task = TaskView.MaskForeignChats(TaskView.ForWrite(result.Epic, UserId),
                    sessions, projects, ChatAudience.Viewer(UserId)),
            }),
            FeatureChatNaming.RenameOutcome.NotFound => NotFound(new { error = result.Error, code = result.Code }),
            FeatureChatNaming.RenameOutcome.Forbidden => StatusCode(StatusCodes.Status403Forbidden,
                new { error = result.Error, code = result.Code }),
            FeatureChatNaming.RenameOutcome.Conflict => Conflict(new { error = result.Error, code = result.Code }),
            _ => BadRequest(new { error = result.Error, code = result.Code }),
        };
    }

    // Тело команды переименования фичи из чата (Б1). Поля названы как в контракте команды:
    // chatId — чат, из которого пришло подтверждение; expectedTitle — исходное имя эпика
    // (оптимистичная версия); title — новое имя.
    public sealed record FeatureTitleRenameRequest(string? ChatId, string? ExpectedTitle, string? Title);

    // Опции сериализации — те, что реально уходят на wire (их берёт ETagJsonResult из DI запроса):
    // тело кэша и тело не-кэшированного пути побайтово одинаковы.
    private JsonSerializerOptions MvcJsonOptionsOf() =>
        HttpContext.RequestServices.GetRequiredService<IOptions<MvcJsonOptions>>().Value.JsonSerializerOptions;

    // Узкий снимок сессий владельца (id, taskId, projectId, archived, model, personaId) — единый
    // источник для индекса (GetFeaturesIndex) и ленты одной фичи (GetFeature): fail-closed, чужие/
    // удалённые id чатов в снимок не попадают (GetAllOwnedBy — только живые сессии владельца). Model —
    // Session.Model (null/пусто — «Авто», слот; Б4). PersonaId — Session.PersonaId (W4-1B, оркестратор).
    // S2d-4j: проекции для человека берут снимок ВИДИМЫХ чатов; гард привязки (DenyReason ниже)
    // зовёт машинный FeatureChatDoor.Snapshot напрямую.
    private List<FeatureIndexSession> SessionSnapshot() => FeatureChatDoor.SnapshotVisible(sessions, UserId);

    // Б4/Б5b: готовая функция модели чата (label/full) для проекции фичи. Явная модель
    // (Session.Model) — её имя/метка. «Авто» — боевой резолвер ModelAssignmentResolver.ExecutorModel
    // (минор 4): та же модель, что реально едет в чат (уровень задачи → матрицы персоны → дефолт
    // места «исполнитель» = Strong → UserModelTierResolver.ModelFor, единственная точка, инвариант
    // CLAUDE.md). assignments null (Llm выключена) → null (без разворота). Функцию передаём
    // в проектор: он в Main не лезет (инвариант изоляции вертикалей).
    // Имя персоны для узла графа процесса (B01): только персона, видимая вызывающему (ResolvePersona
    // с правом Read: своя глобальная или командная проекта), иначе null.
    private string? PersonaNameOf(string personaId) =>
        access?.ResolvePersona(UserId, personaId, ProjectRight.Read) is { } scope
            ? personas.Get(personaId, scope.TenantOwnerId)?.Name
            : null;

    // internal — тестовый хук (минор 5): сверка owner-check задачи (чужая задача → «без задачи»).
    internal Func<FeatureIndexSession,(string? Label, string? Full)>? ChatModelResolver()
    {
        if (assignments is null) return null;
        return s =>
        {
            // Явная модель чата: имя + короткая метка.
            if (!string.IsNullOrWhiteSpace(s.Model))
                return (ModelShortLabel(s.Model), ModelDisplayName(s.Model));
            // «Авто»: боевой резолвер. tasks.GetById — общий словарь, поэтому проверяем владельца
            // (fail-closed, минор 5): чужая задача → как без задачи (резолв по персоне/месту).
            var task = s.TaskId is not null ? tasks.GetById(s.TaskId) : null;
            if (task is not null && task.OwnerId != UserId) task = null;
            var persona = task?.PersonaId is not null ? personas.Get(task.PersonaId, UserId) : null;
            // (минор 8) assignments здесь не null (null-случай — Llm выключена — обработан выше,
            // функция не создаётся) → мёртвая проверка убрана.
            string? model = task is not null
                // Слот задачи: уровень задачи (постановщик) → PersonaModel (модель персоны → уровень).
                ? assignments.ExecutorModel(task, persona, UserId)
                // Задачи нет (или чужая): модель персоны; у персоны без явной модели/уровня
                // подхватывается дефолт места «исполнитель» (Strong) — PersonaModel(placeDefaultTier:
                // Strong). Персоны нет (null) → null: «Авто» без модели (в контексте фичи места нет).
                : assignments.PersonaModel(persona, UserId,
                    LocalActionCatalog.DefaultTierOf(LocalActionCatalog.TasksExecutor));
            var full = model is null ? "Авто" : $"Авто → {ModelDisplayName(model)}";
            return ("Авто", full);
        };
    }

    // Тестовый шов (доработка R-2 D2): действие между построением+сериализацией и перепроверкой
    // ревизии — детерминированная точка гонки мутации↔публикации (FeatureIndexByteCacheTests).
    // Шов — точечный DI-сервис: контроллер резолвит его из контейнера ЗАПРОСА; в проде сервис
    // нигде не зарегистрирован → null. Тест регистрирует свой экземпляр в своём хосте
    // (ExtraServices фикстуры) — счётчик построений отражает только запросы этого класса:
    // прежде static Action был общим на процесс и его дёргал любой запрос к эндпоинту в любом
    // хосте, включая параллельный тестовый класс (ChatListConditionalGetTests).
    // AsyncLocal как скоуп пробован первым и отвергнут измерением: значение, выставленное в
    // тесте, не доезжает до запроса — TestServer изолирует контекст своего pipeline (own=0).
    //
    // Резолвится один раз на запрос, до цикла попыток. GetService (не GetRequiredService):
    // отсутствие регистрации — штатный прод-путь (null), не ошибка.
    private FeatureIndexTestHooks? FeatureIndexHooksForRequest =>
        HttpContext.RequestServices.GetService<FeatureIndexTestHooks>();

    // DECLARATION PLACE — держится после тела ChatModelResolver (доработка D2, регрессия
    // предгейта b8e295a4): PersonaScopeGuardTests — текстовый сторож, он приписывает инлайновый
    // вызов PersonaManager последнему объявлению класса/метода перед позицией вызова. Вложенный
    // класс между объявлением TasksController и телом ChatModelResolver сдвигал ключ легального
    // вызова personas.Get(task.PersonaId, UserId) (allow-list «TasksController.ChatModelResolver») на
    // «FeatureIndexTestHooks.ChatModelResolver» и красил сторож (c5d382f01). Порядок вложенных
    // типов в C# на поведение не влияет; новый инлайновый резолв, ключованный вызывающим, —
    // только через ResolvePersona (разрез §5 п.2).
    internal sealed class FeatureIndexTestHooks
    {
        public Action? AfterBuild { get; set; }
    }

    // Полное имя модели для чипа: Claude → «Claude {Семейство}», иначе id модели как есть.
    // internal — для сверки «Авто» с боевым резолвером (тест минора 4).
    internal static string? ModelDisplayName(string? model)
    {
        if (string.IsNullOrWhiteSpace(model)) return null;
        if (ClaudeModelFamily.Resolve(model) is { } family)
            return $"Claude {family.DisplayName}";
        return model;
    }

    // Короткая метка модели: Claude → семейство («Opus»), иначе первое слово id («Qwen»).
    private static string? ModelShortLabel(string? model)
    {
        if (string.IsNullOrWhiteSpace(model)) return null;
        if (ClaudeModelFamily.Resolve(model) is { } family)
            return family.DisplayName;
        return model.Split(' ')[0];
    }

    // Одна фича по id эпика (волна 2 «Обзор фич», GET /api/tasks/features/{featureId}):
    // обёртка { run, events, eventsTotal } — агрегат (Project, без новой арифметики) + лента
    // событий (BuildEvents, порядок как отдаёт функция) + общее число событий до обрезки.
    // [Authorize], владелец из claim (не из маршрута); нет эпика/чужой/удалён → один 404
    // (не отличаем: это же состояние «Фичу удалили» на фронте). Подсистема Tasks выключена
    // (features == null) → честный 503 (ADR-014, как у GetFeatures/GetFeaturesIndex). Ручка
    // от фич-флагов не зависит. ?eventsLimit=: не задан → 100; "all"/"0" → все; N (целое > 0)
    // → N; прочее → 100.
    // B1b: ответ получает аддитивное поле brief (сводка состояния, разрез п.6) — FeatureBrief.Build
    // над теми же run/timeline, что идут в stats; индекс и список brief не несут.
    // п.7: белый список символов id фичи (как resumeSessionId): GUID/строка id без спецсимволов.
    // Нестандартный id (слеш, «..», >128) → 404 «Фича не найдена» (тело как у «нет эпика»).
    private static readonly System.Text.RegularExpressions.Regex FeatureIdPattern =
        new(@"^[A-Za-z0-9_-]{1,128}$", System.Text.RegularExpressions.RegexOptions.Compiled);

    [HttpGet("features/{featureId}")]
    public async Task<IActionResult> GetFeature(string featureId, [FromQuery] string? eventsLimit = null)
    {
        if (features is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        // п.7: нестандартный id (символы вне белого списка) → тот же 404, что «нет эпика»:
        // lookup по кривому id (с «/» или «..») не идёт, фронт 404 не различает.
        if (!FeatureIdPattern.IsMatch(featureId))
            return NotFound(new { error = "Фича не найдена" });
        // ProjectFull: ПОЛНЫЙ (необлегчённый) run — null, если эпика нет (нет/чужой/удалён —
        // один 404, см. выше). Тело совпадает с 404 POST merge: { error: "Фича не найдена" }
        // (фронт читает error).
        // Б7: снимок сессий владельца → исполнители/шаги/витки (chatId/reviewChatId) fail-closed,
        // как sessionId события ниже; одинаковые исполнители, что в features?sessionId= (ProjectForSession).
        // Б4: chats[] — все чаты фичи из снимка владельца (fail-closed); modelLabel/modelFull — та же
        // функция (ChatModelResolver), что у исполнителей: список и страница дают одинаковые.
        var snapshot = SessionSnapshot();
        var resolver = ChatModelResolver();
        var run = features.ProjectFull(featureId, UserId, snapshot, resolver, PersonaNameOf);
        if (run is null) return NotFound(new { error = "Фича не найдена" });
        // Снимок сессий владельца — как для индекса (SessionSnapshot): sessionId события наружу
        // только если в нём (fail-closed: удалённый/чужой чат → null). Лента считается по
        // ПОЛНОМУ run: reason вердикта = Verification.Notes, который Slim обнуляет для
        // списков/ответа (контракт master). run в ответе облегчён (SlimRun) — тот же контракт.
        var journalResult = journal?.Read(UserId, featureId);
        var all = FeatureProjector.BuildEvents(run, snapshot, journalResult?.Entries);
        var eventsTotal = all.Count;
        var events = all.Take(ResolveEventsLimit(eventsLimit)).ToList();
        // Б-pl: документы фичи (вкладка «Планы и макеты») — СПИСОК (без текста) по ПОЛНОМУ run
        // (до SlimRun: Slim обнуляет ResultMarkdown, а hasText/mockupPaths — из него).
        var plans = FeatureProjector.BuildPlans(run);
        // Б4: chats[] — все чаты фичи из снимка владельца; только features/{id}
        // (в SlimRun/индекс chats не входит). Набор и kind — единое правило FeatureChatMembership
        // (W4-CHT-B), локальной копии по TaskId/признакам эпика нет (BuildFeatureChats).
        var allFeatureTasks = new List<TaskItem> { run.Epic };
        allFeatureTasks.AddRange(run.Steps);
        allFeatureTasks.AddRange(run.Reviews);
        allFeatureTasks.AddRange(run.Qa);
        if (run.Final is not null) allFeatureTasks.Add(run.Final);
        if (run.Merge is not null) allFeatureTasks.Add(run.Merge);
        allFeatureTasks.AddRange(run.Cut);
        // W4-CHT-B2: design и безролевые задачи — тоже задачи фичи: их чаты должны быть
        // в «Чатах» так же, как в индексе (тот же состав, что FeatureTasks).
        allFeatureTasks.AddRange(run.Design);
        allFeatureTasks.AddRange(run.Plan);
        allFeatureTasks.AddRange(run.Unroled);
        var chats = FeatureProjector.BuildFeatureChats(run.Epic, allFeatureTasks, snapshot, resolver);
        // FS-B3a: materials[] — документы (материалы) всех задач фичи с taskId автора (состав
        // allFeatureTasks = тот же, что у ленты событий и chats[]; полноту состава держит
        // сторож AllRunTasks_и_BuildPlans_НесутЗадачиКаждойРоли). Отбор, дубли, порядок и
        // потолок — в FeatureMaterials.Build (чистая функция); здесь только вызов.
        var materials = FeatureMaterials.Build(allFeatureTasks, run.Epic.ProjectId);
        // Б5a/Б5b: stats — график времени фичи по ПОЛНОМУ run (до SlimRun: интервалы work из
        // ClaudeStartedAt/CompletedAt, которые Slim не трогает, но run облегчён для ответа).
        // Индекс/список stats НЕ несут (лёгкий путь) — только страница фичи: чтение журнала
        // (FeatureJournalStore.Read) — ТОЛЬКО здесь, не в индексе/списке.
        // Б5b: журнал фичи (опционально — null, если подсистема Tasks выключена): полный
        // (StartsWithCreated && !Truncated) → timeline в точном режиме (work/waiting/error/idle)
        // и модели breakdown из журнала; иначе approx (по задачам). Выключенный журнал →
        // source=approx, не 500 (Read сам не бросает: fail-closed на кривой id/отсутствие файла).
        var journalComplete = journalResult is { StartsWithCreated: true, Truncated: false };
        // Б6: breakdown (разрезы по персонам/моделям/ролям) + longestNow («дольше всех сейчас») —
        // тоже по ПОЛНОМУ run, на том же снимке владельца (fail-closed) и now. Журнал полный →
        // модели из журнала (turn.model), иначе из снимка через resolver (резолв «Авто» — Б4).
        var now = DateTime.UtcNow;
        // Б9b/Б9c: расход фичи (stats.spend). Атрибуция (единое правило членства,
        // FeatureChatMembership — доработка Б9c): задачи фичи (id) + сессии (LinkedSessionId) +
        // чаты, состоящие ТОЛЬКО в этой фиче (M[c] = {F}); ОБЩИЕ чаты (M[c] ⊇ {F}, |M[c]| ≥ 2)
        // вычитаются из прямого среза (exclude) и делятся поровну (shared). Шов опционален:
        // null (Spend выключен) → spend = null, не 500.
        var taskIds = allFeatureTasks
            .Select(t => t.Id)
            .Where(id => id is not null)
            .Select(id => id!)
            .ToHashSet(StringComparer.Ordinal);
        var F = run.Epic.Id;
        var owner = tasks.GetByOwner(UserId).ToList();
        // Единое правило «чат → фичи» (executor ∪ curator ∪ orchestrator), без фильтра по проекту.
        var membership = FeatureChatMembership.Build(owner, snapshot);
        // Общие чаты фичи: входят в 2+ фичи (F ∈ M[c], |M[c]| ≥ 2). Исключение главнее обеих осей.
        var sharedChatIds = membership
            .Where(kv => kv.Value.Contains(F) && kv.Value.Count >= 2)
            .Select(kv => kv.Key)
            .ToHashSet(StringComparer.Ordinal);
        // sessionIds: LinkedSessionId задач + чаты, состоящие ТОЛЬКО в этой фиче (M[c] = {F}),
        // минус общие (они — в долю, не в прямой срез).
        var sessionIds = allFeatureTasks
            .Select(t => t.LinkedSessionId)
            .Where(id => id is not null)
            .Select(id => id!)
            .ToHashSet(StringComparer.Ordinal);
        foreach (var (chatId, feats) in membership)
            if (feats.Count == 1 && feats.Contains(F))
                sessionIds.Add(chatId);
        sessionIds.ExceptWith(sharedChatIds);
        // Один проход (Slice): итог и записи из одного набора — без окна рассогласования между
        // двумя отдельными сканами стора (минор доработки Б9b). spend null (Spend выключен) →
        // оба null, как раньше (spend?.Totals / spend?.Records).
        FeatureSpendTotals? spendTotals = null;
        IReadOnlyList<FeatureSpendRecord>? spendRecords = null;
        if (spend is not null)
            (spendTotals, spendRecords) = spend.Slice(UserId, taskIds, sessionIds, sharedChatIds, from: run.Epic.CreatedAt);

        // Б9c: доля ОБЩИХ (оркестраторских) чатов фичи. «Общий чат» — чат, входящий в 2+ фичи
        // владельца (единое правило FeatureChatMembership: executor ∪ curator ∪ orchestrator
        // эпика и дочерних задач). Их расход делится ПОРОВНУ (1/N) между фичами, активными на
        // момент хода (state ∈ {running, waiting, merging}). Доля текущей фичи → stats.spend.shared
        // + ВКЛЮЧЕНА в итоги. Нет общих чатов или Spend выключен (spendTotals null) → shared: null.
        FeatureSpendShared? shared = null;
        bool sharedCostPartial = false;
        var sharedHidden = new List<string>();
        if (spendTotals is not null && sharedChatIds.Count > 0)
        {
            // (1) Карта chatId → M[c] (состав каждого общего чата фичи) — знаменатель записи.
            //     M[c] = membership[c]: множество фич, в которые чат входит (FeatureChatMembership).
            var chatParticipants = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
            foreach (var chatId in sharedChatIds)
                chatParticipants[chatId] = membership[chatId];

            // (2) Кэш журнала на запрос (решение Александра, п.в): featureId → FeatureJournalReadResult?,
            //     Read один раз на фичу, включая текущую (journalResult уже прочитан выше) —
            //     глобального кэша нет. journal null (подсистема выключена) → null, не 500.
            var journalCache = new Dictionary<string, FeatureJournalReadResult?>(StringComparer.Ordinal)
            {
                [run.Epic.Id] = journalResult,
            };
            FeatureJournalReadResult? ReadJournal(string fid)
            {
                if (!journalCache.TryGetValue(fid, out var jr))
                {
                    jr = journal?.Read(UserId, fid);
                    journalCache[fid] = jr;
                }
                return jr;
            }
            // Журнал фичи полный: StartsWithCreated && !Truncated (единый предикат, как в п.4).
            bool JournalComplete(string fid) =>
                ReadJournal(fid) is { StartsWithCreated: true, Truncated: false };

            // (3) Участницы = объединение M[c] по общим чатам фичи (для интервалов и minCreated).
            var participants = new HashSet<string>(StringComparer.Ordinal);
            foreach (var chatId in sharedChatIds)
                foreach (var fid in membership[chatId])
                    participants.Add(fid);

            // (4) ОДИН проход по участницам (решение Александра, п.8: один ProjectFull на
            // участницу): ProjectFull даёт и интервалы, и Epic.CreatedAt — для границы окна (from)
            // и для clipFrom journal-интервалов (знаменатели режимов однородны: оба обрезаются по
            // epic.CreatedAt, минор 3). Источник интервалов выбирается ПО УЧАСТНИЦЕ: полный
            // журнал участницы → её интервалы из её журнала, иначе approx. Так интервалы фичи
            // не зависят от того, чьё состояние запрашивают (глобальный выбор по объединению
            // давал F+H ≠ расход чата: у F в запросе от F approx, в запросе от H журнал).
            var activities = new List<FeatureActivity>();
            var minCreated = DateTime.MaxValue;
            foreach (var fid in participants)
            {
                var p = features!.ProjectFull(fid, UserId, snapshot, resolver);
                var intervals = JournalComplete(fid)
                    ? SharedSpendSplitter.JournalActivity(ReadJournal(fid)!, now, p?.Epic.CreatedAt)
                    : SharedSpendSplitter.ApproxActivity(p, now);
                activities.Add(new FeatureActivity(fid, intervals));
                if (p is not null && p.Epic.CreatedAt < minCreated)
                    minCreated = p.Epic.CreatedAt;
            }
            if (minCreated == DateTime.MaxValue) minCreated = run.Epic.CreatedAt;

            // (5) Записи ВСЕХ общих чатов — ОДИН Records (from = min CreatedAt участниц).
            var sharedRecords = spend!.Records(UserId, [], sharedChatIds, [], from: minCreated);

            // (6) Метод каждого общего чата: journal, если (a) журналы ВСЕХ M[c] полные И
            //     (b) среди записей чата в окне нет дневных строк; иначе approx. Дневная строка
            //     понижает метку независимо от активных (п.5). Итог фичи: journal, только если
            //     ВСЕ её общие чаты journal (смысл метки — комментарий у FeatureSpendShared.Method).
            var method = "journal";
            foreach (var (chatId, m) in chatParticipants)
            {
                var complete = m.All(JournalComplete);
                var hasDaily = sharedRecords.Any(r => r.SessionId == chatId && r.IsDaily);
                if (!(complete && !hasDaily)) { method = "approx"; break; }
            }

            // (7) Деление: знаменатель = M[rec.SessionId] (состав чата), не объединение участниц.
            var (share, shareCostPartial, shareHidden) =
                SharedSpendSplitter.Split(sharedRecords, activities, chatParticipants, run.Epic.Id, method);
            sharedCostPartial |= shareCostPartial;
            sharedHidden.AddRange(shareHidden);
            if (share.Turns > 0 || share.InputTokens > 0 || share.OutputTokens > 0
                || share.CacheReadTokens > 0 || share.CacheCreationTokens > 0 || share.CostUsd > 0)
                shared = share;
        }
        sharedHidden = sharedHidden.Distinct(StringComparer.Ordinal).OrderBy(m => m, StringComparer.Ordinal).ToList();

        // FeatureSpendTotals + доля общего чата → FeatureSpend (camelCase в JSON). Итоги
        // (токены/цена/costPartial/hiddenCostModels) ВКЛЮЧАЮТ долю: токены и цена складываются,
        // costPartial/hiddenCostModels — объединяются (та же логика надёжности цены, что в срезе).
        var allHidden = spendTotals is null
            ? sharedHidden
            : spendTotals.HiddenCostModels.Concat(sharedHidden)
                .Distinct(StringComparer.Ordinal).OrderBy(m => m, StringComparer.Ordinal).ToList();
        FeatureSpend? featureSpend = spendTotals is null ? null : new FeatureSpend(
            InputTokens: spendTotals.InputTokens + (shared?.InputTokens ?? 0),
            OutputTokens: spendTotals.OutputTokens + (shared?.OutputTokens ?? 0),
            CacheReadTokens: spendTotals.CacheReadTokens + (shared?.CacheReadTokens ?? 0),
            CacheCreationTokens: spendTotals.CacheCreationTokens + (shared?.CacheCreationTokens ?? 0),
            CostUsd: spendTotals.CostUsd + (shared?.CostUsd ?? 0),
            CostPartial: spendTotals.CostPartial || sharedCostPartial,
            HiddenCostModels: allHidden,
            // from — контракт string (не null, TS featureStats.ts): срез пуст (записей нет) →
            // дата начала фичи (создание эпика), не null (решение по минору Б9b: не правим TS-тип).
            From: (spendTotals.From ?? DateOnly.FromDateTime(run.Epic.CreatedAt)).ToString("yyyy-MM-dd"),
            Shared: shared);
        var (breakdown, longestNow) = FeatureBreakdown.Build(run, journalResult, snapshot, resolver, now, spendRecords);
        // ST-B1: «типичная фича проекта» — медиана и p25–p75 длительности, ожидания и возвратов
        // по смерженным фичам того же проекта и владельца (текущая исключена; null — смерженных
        // меньше трёх). Длительность и возвраты — из уже посчитанного Summary/Verdicts (чистая
        // проекция, кэш на ревизию данных); ожидание — только из полного журнала. Выборка и
        // стоимость — в комментарии FeatureTypical.cs.
        var typical = FeatureTypical.Build(owner, UserId, run.Epic.ProjectId, run.Epic.Id,
            fid => journal?.Read(UserId, fid), now);
        // B1b: timeline — локальная: тот же экземпляр идёт в stats и в brief (FeatureBrief),
        // второй FeatureTimeline.Build запрещён (разрез п.7: «те же экземпляры»).
        var timeline = FeatureTimeline.Build(run, journalResult, now);
        var stats = new FeatureStats(
            Source: journalComplete ? "journal" : "approx",
            Truncated: journalResult?.Truncated ?? false,
            Timeline: timeline,
            Breakdown: breakdown,
            LongestNow: longestNow,
            Spend: featureSpend,
            Typical: typical,
            // FS-M56 (величина 5): медиана шага этой фичи — по уже посчитанным run.StepChains,
            // второго прохода по задачам нет.
            StepMedianMinutes: FeatureStats.StepMedianOf(run),
            // FS-M478 (величины 4, 7, 8): отклонение оценок — по тому же journalResult, что уже
            // прочитан выше (B1b: второго чтения журнала нет).
            EstimateDrift: FeatureEstimateDrift.Build(run, journalResult));
        // B1b: brief — сводка состояния фичи (разрез п.6): чистая функция над теми же run/timeline/typical,
        // что пошли в stats: ни второго ProjectFull, ни второго FeatureTimeline.Build, ни второго
        // FeatureTypical.Build (разрез п.7). B2b: estimate считается над этим же typical; queue/note — null.
        // queueStartEstimate: набор фич проекта нужен, только когда фича сама стоит в очереди.
        var projectRuns = run.Queue is null ? null : features!.ProjectAll(UserId, snapshot);
        var brief = FeatureBrief.Build(run, timeline, typical, now, projectRuns, FeatureQueuePolicy.Limit(config));
        // B02: срок метастроки — тот же brief.eta (единая точка правды), без второго расчёта.
        run.ApplyEta(brief.Eta?.Minutes);
        // Б-mk-b: макеты фичи (вкладка «Планы и макеты»): mockups[] + mockupsUnavailable.
        // Порядок и fail-closed — в BuildMockups (ADR-031 «Макеты фичи»).
        var (mockups, mockupsUnavailable) = await BuildMockups(run, catalog);
        return Ok(new { run = FeatureChatDoor.MaskRunChats(FeatureProjector.SlimRun(run), sessions, projects, UserId), events, eventsTotal, chats, plans, materials, stats,
            brief, mockups, mockupsUnavailable });
    }

    // ─── W4-ANB: резюме фичи (POST /api/tasks/features/{featureId}/summary) ──────────────────
    // Авторезюме по кнопке (разрез §4): вход модели — детерминированная выжимка FeatureRun
    // (FeatureSummaryDigest), исполнитель — место «feature-summary» (по умолчанию локаль,
    // админский выбор в «Поставщиках моделей»). Кэш в памяти процесса: тот же отпечаток
    // выжимки отдаётся без вызова модели (cached: true); ?force=true — пересчёт. Автоматического
    // запуска нет (решение Андрея): только по кнопке. 404 — тело как у GET features/{id};
    // 503 — подсистема выключена; 502 — отказ модели (таймаут — LlmTimeoutException) с причиной.
    [HttpPost("features/{featureId}/summary")]
    public async Task<IActionResult> FeatureSummary(string featureId, [FromQuery] bool force = false,
        CancellationToken ct = default)
    {
        if (features is null || summary is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        if (!FeatureIdPattern.IsMatch(featureId))
            return NotFound(new { error = "Фича не найдена" });

        // Владелец из claim, как у GetFeature: нет эпика/чужой/удалён → один 404. Выжимка
        // считается по облегчённому run: причина витка живёт в Rounds[].Reason (Slim гасит
        // Verification.Notes у задач, не у витков) — отдельного ProjectFull не нужно.
        var run = features.Project(featureId, UserId);
        if (run is null) return NotFound(new { error = "Фича не найдена" });

        try
        {
            var res = await summary.SummarizeAsync(UserId, featureId, run, force, ct);
            return Ok(new { text = res.Text, generatedAt = res.GeneratedAt, model = res.Model,
                cached = res.Cached, usage = res.Usage, eventCount = res.EventCount });
        }
        catch (InvalidOperationException ex)
        {
            // LlmTimeoutException — потомок InvalidOperationException: причина в сообщении
            // («не ответил за отведённое время» / «вернула пустой ответ»).
            return StatusCode(502, new { error = ex.Message });
        }
    }

    // ─── W4-HOLD-B2: удержание фичи (POST/DELETE /api/tasks/features/{featureId}/hold) ────────
    // Контракт §1 (docs/research/feature-lifecycle-shared-chat-cut-2026-10.md): Hold ставит
    // только человек — сервисный токен (typ=svc) получает 403 на обе ручки. Эти ручки только
    // пишут поле эпика и записи журнала held/hold_cleared; прерывание идущих ходов — шаг D.
    // Fail-closed: 503 (подсистема выключена), 404 (нет/чужой/кривой id — тело как у GET),
    // 400 (неизвестный reason), 409: merged/closed/merging; queue для merge_pending
    // (FeatureQueuePolicy.QueueDenied — тот же список, что QUEUE_DENIED фронта);
    // draft после первого запуска шага; manual/queue поверх существующего draft; DELETE без
    // удержания. POST 200 — тело
    // { interrupted: [taskId] } (контракт :364, W4-HOLD-D2): прерванные этой паузой задачи.

    // Тело POST hold: reason — словарь FeatureHoldReasons (draft | manual | queue).
    public record FeatureHoldRequest(string? Reason);

    [HttpPost("features/{featureId}/hold")]
    public async Task<IActionResult> SetFeatureHold(string featureId, [FromBody] FeatureHoldRequest? req)
    {
        if (IsServiceToken)
            return StatusCode(403, new { error = "Удержание фичи ставит только человек" });
        if (features is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        // Тот же 404 с телом, что у GET features/{id} (фронт различает не должен).
        if (!FeatureIdPattern.IsMatch(featureId))
            return NotFound(new { error = "Фича не найдена" });

        var run = features.Project(featureId, UserId);
        if (run is null) return NotFound(new { error = "Фича не найдена" });

        // Завершённые и мержащиеся фичи на паузу не ставят: merged/closed — удерживать нечего,
        // merging — мерж пауза не трогает вовсе (контракт §1: «на нём ручка отвечает 409»).
        if (run.State == FeatureStates.Merged)
            return Conflict(new { error = "Фича уже смержена" });
        if (run.State == FeatureStates.Closed)
            return Conflict(new { error = "Фича закрыта" });
        if (run.State == FeatureStates.Merging)
            return Conflict(new { error = "Мерж идёт: пауза на мерж не ставится" });

        var reason = req?.Reason is null ? null : req.Reason.Trim();
        if (string.IsNullOrEmpty(reason))
            return BadRequest(new { error = "Нужен reason удержания (draft | manual | queue)" });
        if (reason != FeatureHoldReasons.Draft && reason != FeatureHoldReasons.Manual
            && reason != FeatureHoldReasons.Queue)
            return BadRequest(new { error = "Неизвестный reason удержания: " + reason });

        // Очередь (волна 6, решение 19.10 п. 5): фичу, которая уже уступила слот или завершена,
        // в очередь не ставят — иначе merge_pending уходит в paused и тревога мержа исчезает.
        // Единственное выражение правила — FeatureQueuePolicy.QueueDenied; тот же список, что
        // QUEUE_DENIED на фронте (FeaturePageHeader.tsx), расхождение ловится тестом
        // FeatureQueuePolicyTests.QueueDenied_Совпадает_СФронтовымQUEUE_DENIED. Для merged/
        // closed/merging до этой ветки уже стоит общий отказ выше — ветка полная, чтобы
        // правило жило в одном месте.
        if (reason == FeatureHoldReasons.Queue && FeatureQueuePolicy.QueueDenied(run))
            return Conflict(new { error = "Фича уже уступила слот или завершена: в очередь она не ставится" });

        // Draft — черновик: фичу готовят, до первого запуска шага (решение 23.10: «только до
        // первого запуска шага, иначе 409»). Тот же предикат anyStarted, что в проекторе.
        if (reason == FeatureHoldReasons.Draft && FeatureAnyStarted(featureId))
            return Conflict(new { error = "Draft только до первого запуска шага" });
        // Manual поверх draft: фича не начиналась — останавливать нечего, черновик снимают clear,
        // а не переклейкой в паузу. Queue поверх draft разрешён (волна 6): «поставить в очередь»
        // — штатный путь черновика, фича встаёт в очередь проекта вместо немедленного запуска.
        if (reason == FeatureHoldReasons.Manual && run.Epic.Hold?.Reason == FeatureHoldReasons.Draft)
            return Conflict(new { error = "Фича в черновике: ручное удержание поверх draft" });

        var epic = tasks.SetHold(featureId, reason);
        if (epic is null) return NotFound(new { error = "Фича не найдена" });
        // W4-HOLD-E (контракт §1, :208): помеченные ходы прерываются физически — тот же путь,
        // что «Стоп»: процесс гасится, очередь замораживается, прерванный ход не присылает result
        // и не докладывает постановщику. Ключевой чат оркестратора не трогается — внутри сервиса.
        executor.InterruptFeatureTurnsOnHold(featureId, UserId);
        // Дефект 8a94dede (возврат QA): постановка паузы молчала — страница фичи и список
        // задач остаются «идёт» после «Пауза», экран противоречит тосту. Снятие вещает
        // (TaskExecutionService.cs:1343), поэтому здесь — тот же формат: task_changed(updated)
        // в группу владельца для эпика (с Hold — проектор по нему считает state=paused)
        // и каждого шага, помеченного этой паузой. Без вещания стор обновляется только по
        // снятию — асимметрия, которую Вера и зафиксировала.
        await broadcaster.ToTaskBoard(UserId, epic.ProjectId, new TaskChangedMessage("updated", epic), sessions, projects);
        foreach (var t in tasks.GetByOwner(UserId))
        {
            if (t.FeatureId != featureId) continue;
            if (t.ExecutorStopReason != ExecutorStopClassifier.FeatureHeldReason) continue;
            await broadcaster.ToTaskBoard(UserId, t.ProjectId, new TaskChangedMessage("updated", t), sessions, projects);
        }
        // W4-HOLD-D2 (контракт :364): ответ — прерванные этой паузой задачи. Тот же набор,
        // что поле run.interrupted на странице («на паузе» читает его, а не пустой now), —
        // не отдельный счёт. Повторный hold с тем же reason идемпотентен по записи и Since,
        // но набор interrupted пересчитывается: guard только на записи Hold, цикл пометки
        // живёт на каждом вызове — ходы, начатые после первой паузы, добавляются.
        var after = features.Project(featureId, UserId);
        // Очередь проекта: черновик, ставший queue, и пауза на слоте меняют занятость — пересчёт
        // (сбой внутри сервиса глотается: ответ ручки от него не зависит).
        if (queue is not null) await queue.RebalanceAsync(UserId, epic.ProjectId);
        return Ok(new { interrupted = after?.Interrupted ?? [] });
    }

    // ─── B3: голос фичи (PUT /api/tasks/features/{featureId}/note) ────────────────────────────
    // Пишет человек (сервисный токен → 403, как у hold). At/StageAtWrite/StateAtWrite ставит
    // сервер из проекции; стадия — активная стадия конвейера (FeatureBrief.ActiveStageOf, та же
    // база, что у StaleOf — B14 возврат FIN); категория — FeatureBrief.KindAtWriteOf, та же
    // величина, что brief.kind (B15, дефект 415c1c80); пустой text снимает голос. Не-эпик → 400,
    // чужой/кривой id → 404. Снимок учёта для журнала оценок (FS-O2b) — тот же run: stage из
    // активной стадии, planState/accepted/total из run.StepProgress.

    // Тело PUT note: text и необязательная оценка оркестратора (featureEstimate) — прочих полей FeatureNote
    // у клиента нет.
    public record FeatureNoteRequest(string? Text, FeatureEstimate? FeatureEstimate = null);

    [HttpPut("features/{featureId}/note")]
    public async Task<IActionResult> SetFeatureNote(string featureId, [FromBody] FeatureNoteRequest? req)
    {
        if (IsServiceToken)
            return StatusCode(403, new { error = "Голос фичи пишет оркестратор или человек" });
        if (features is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        if (!FeatureIdPattern.IsMatch(featureId))
            return NotFound(new { error = "Фича не найдена" });

        var epic0 = tasks.GetByOwner(UserId).FirstOrDefault(t => t.Id == featureId);
        if (epic0 is null) return NotFound(new { error = "Фича не найдена" });
        if (epic0.Role != TaskRoles.Feature)
            return BadRequest(new { error = "Голос пишется только у фичи (role=feature)" });
        FeatureEstimate? estimate = null;
        if (req?.FeatureEstimate is { } rawEstimate)
        {
            if (string.IsNullOrWhiteSpace(req.Text))
                return BadRequest(new { error = "Оценка пишется вместе с голосом" });
            estimate = rawEstimate.Normalize().NullIfEmpty();
            if (estimate?.Validate() is { } invalid) return BadRequest(new { error = invalid });
        }
        var run = features.Project(featureId, UserId);
        if (run is null) return NotFound(new { error = "Фича не найдена" });

        TaskItem? epic;
        try
        {
            // FS-O1: сдвиг оценки сверх порога без why — тот же 400-текст, что у MCP-двери
            // (гейт в TaskManager под замком записи), а не 500 от необработанного исключения.
            // FS-O2b: снимок учёта для строки estimate_set — из той же проекции, что штамп
            // (run построена выше, одного раза): базовый срок TaskManager пишет только при
            // planState == "cut", без контекста он не пишется вовсе.
            var stageAtWrite = FeatureBrief.ActiveStageOf(run);
            epic = tasks.SetFeatureNote(featureId, req?.Text, null, true,
                stageAtWrite, FeatureBrief.KindAtWriteOf(run), estimate,
                new TaskManager.FeatureEstimateContext(stageAtWrite,
                    run.StepProgress.PlanState, run.StepProgress.Accepted, run.StepProgress.Total));
        }
        catch (TaskManager.FeatureEstimateShiftException ex)
        {
            return BadRequest(new { error = ex.Message });
        }
        if (epic is null) return NotFound(new { error = "Фича не найдена" });
        await broadcaster.ToTaskBoard(UserId, epic.ProjectId, new TaskChangedMessage("updated", epic), sessions, projects);
        return Ok(new { note = epic.Note is null ? null : new { text = epic.Note.Text, at = epic.Note.At } });
    }

    [HttpDelete("features/{featureId}/hold")]
    public async Task<IActionResult> ClearFeatureHold(string featureId)
    {
        if (IsServiceToken)
            return StatusCode(403, new { error = "Удержание фичи снимает только человек" });
        if (features is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });
        if (!FeatureIdPattern.IsMatch(featureId))
            return NotFound(new { error = "Фича не найдена" });

        var run = features.Project(featureId, UserId);
        if (run is null) return NotFound(new { error = "Фича не найдена" });
        // Тело снятия (подсчёт resumed/expired, вещание, продолжение ходов, повтор после
        // сбоя продолжения) — один общий метод сервиса: другой копии у ручки быть не должно.
        var release = await executor.ReleaseFeatureHold(featureId, UserId, run.Epic.Hold);
        // Освободившийся слот (снята пауза/черновик — занятость фичи изменилась): очередь проекта
        // пересчитывается и после неуспешного исхода — пересчёт идемпотентен.
        if (queue is not null) await queue.RebalanceAsync(UserId, run.Epic.ProjectId);
        return release.Outcome switch
        {
            FeatureHoldReleaseOutcome.NotHeld => Conflict(new { error = "Фича не удержана: снимать нечего" }),
            FeatureHoldReleaseOutcome.NotFound => NotFound(new { error = "Фича не найдена" }),
            FeatureHoldReleaseOutcome.Repeated => Ok(new { resumed = release.Resumed, expired = release.Expired, repeated = true }),
            FeatureHoldReleaseOutcome.Released => Ok(new { resumed = release.Resumed, expired = release.Expired }),
            // Новый исход без явной ветки не должен молча стать «успехом» с пустыми списками.
            _ => throw new InvalidOperationException($"Неизвестный исход снятия удержания: {release.Outcome}"),
        };
    }

    // Любая задача фичи хоть раз запускалась — «первый запуска шага» состоялся. Тот же состав
    // задач, что FeatureTasks в проекторе (эпик + дочерние по FeatureId), и тот же признак
    // anyStarted (ClaudeStartedAt ≠ null) — гард draft не должен расходиться с состоянием.
    private bool FeatureAnyStarted(string featureId) =>
        tasks.GetByOwner(UserId).Any(t => (t.Id == featureId || t.FeatureId == featureId)
            && t.ClaudeStartedAt is not null);

    // Б-mk-b: склейка макетов фичи (ADR-031 «Макеты фичи»). Порядок (fail-closed, сторож G10):
    //   1. эпик → его проект: только если принадлежит текущему владельцу (GetByOwner);
    //      чужой/нет → mockups: [] (файлы чужого проекта не трогаем);
    //   2. локальный проект (ProjectCapabilities.FilesOnServer=false) → [] + "device"
    //      ДО любого вызова Docs (файлы на устройстве, диск сервера не читаем);
    //   3. Docs: catalog?.Find (null — каталога нет в DI → [] без флага, не 500; в проде
    //      Docs регистрируется безусловно, тумблера нет — ветка защитная, жива в тестах).
    //      W4-5 (п.5.1): если у эпика есть проверенное дерево (FeatureTreePathAsync) — Find
    //      вызывается ДВАЖДЫ: по дереву эпика и по корню проекта. Слияние по относительному
    //      пути: запись дерева побеждает (ветка свежее), Files — объединение путей. Дерева нет
    //      или проверка не прошла — только main, как раньше.
    //   4. FS-B3b: exists/branch каждого файла решает НЕ пара деревьев, а локатор: один
    //      LocateManyAsync на ответ по main и всем worktree проекта (ProjectTreeLocator).
    //      Найден → exists=true, branch — ветка дерева, где найден (null — main); нет →
    //      exists=false. Без локатора (null) — значения каталога/слияния (прежнее поведение).
    //   5. TaskId/AuthorPersonaId записи — по первой (по CreatedAt) задаче фичи, в linkedFiles
    //      которой есть path макета или любой из его files; иначе null. ownerTaskId (FS-B3b) —
    //      автор записи: для записки с шапкой — та же OwnerTask; для запасного пути LinkedFiles —
    //      задача, которая приложила path (см. AuthorTask).
    //   6. Сортировка: ModifiedAt убыв., null в конце (детерминизм — путь).
    private async Task<(IReadOnlyList<MockupEntry> Mockups, string? Unavailable)> BuildMockups(FeatureRun run, MockupCatalog? catalog)
    {
        // 1. Проект эпика: только если он принадлежит текущему владельцу (GetByOwner, fail-closed).
        var project = run.Epic.ProjectId is { } pid
            ? projects.GetByOwner(UserId).FirstOrDefault(p => p.Id == pid)
            : null;
        if (project is null) return ([], null);

        // 2. Локальный проект (файлы на устройстве) → [] + "device" ДО Docs (G10).
        if (!ProjectCapabilities.FilesOnServer(project))
            return ([], "device");

        // 3. Docs: catalog?.Find (null — каталога нет в DI → [] без флага). linkedPaths —
        //    linkedFiles всех задач ПОЛНОГО run (состав — по AllRunTasks), только из проекта
        //    эпика (см. AllLinkedFiles).
        var linkedPaths = AllLinkedFiles(run);

        // W4-5: каталог читает проверенное дерево эпика и main; слияние по относительному
        // пути. Кэш DocsIndexService ключуется корнем — дерево получает свой слот без правок.
        var featureRoot = await FeatureTreePathAsync(run.Epic, project);
        var merged = new Dictionary<string, MockupEntry>(StringComparer.OrdinalIgnoreCase);
        if (featureRoot is not null)
            foreach (var e in catalog?.Find(featureRoot, run.FeatureId, linkedPaths) ?? [])
                merged[e.Path] = e with { Tree = MockupTree.Feature };
        foreach (var e in catalog?.Find(project.RootPath, run.FeatureId, linkedPaths) ?? [])
        {
            if (merged.TryGetValue(e.Path, out var fromTree))
            {
                // W4-5: запись дерева побеждает (tree="feature"), Files — объединение
                // путей: файл, существующий только в main, не исчезает из каталога.
                // FS-B3b: Exists записей здесь не решает ни одно дерево — шаг 4 ниже.
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var files = new List<MockupFile>();
                foreach (var f in fromTree.Files)
                    if (seen.Add(f.Path)) files.Add(f);
                foreach (var f in e.Files)
                    if (seen.Add(f.Path)) files.Add(f);
                merged[e.Path] = fromTree with { Files = files };
            }
            else
            {
                merged[e.Path] = e with { Tree = MockupTree.Main };
            }
        }

        // 4. FS-B3b: exists/branch файлов — вердикт локатора по main и всем worktree проекта,
        //    а не по паре деревьев: карточка не должна говорить «не в master» про файл, который
        //    открывается из ветки шага. Без локатора (null) — значения каталога/слияния
        //    (прежнее поведение W4-5).
        var located = await LocateMockupFilesAsync(project, merged);
        if (located is not null)
        {
            foreach (var key in merged.Keys.ToArray())
            {
                var entry = merged[key];
                var files = new List<MockupFile>(entry.Files.Count);
                foreach (var f in entry.Files)
                    files.Add(located.TryGetValue(f.Path, out var hit)
                        ? f with { Exists = true, Branch = hit.Branch }
                        : f with { Exists = false, Branch = null });
                merged[key] = entry with { Files = files };
            }
        }
        var found = merged.Values;

        // 5. TaskId/AuthorPersonaId — по первой (по CreatedAt) задаче, в linkedFiles которой есть
        //    path макета или любой из его files; иначе null. FS-B3b: ownerTaskId — автор записи
        //    (по ней фронт открывает файл анкером автора, FS-F1f): для записки с шапкой — та же
        //    OwnerTask; для запасного пути LinkedFiles — задача, которая приложила path.
        var attributed = found
            .Select(e =>
            {
                var owner = OwnerTask(run, e);
                var author = e.Source == MockupSource.LinkedFiles ? AuthorTask(run, e) : owner;
                return e with { TaskId = owner?.Id, AuthorPersonaId = owner?.PersonaId, OwnerTaskId = author?.Id };
            })
            .ToList();

        // 6. Сортировка: ModifiedAt убыв., null в конце; детерминизм — путь.
        attributed = attributed
            .OrderBy(e => e.ModifiedAt is null)
            .ThenByDescending(e => e.ModifiedAt ?? DateTime.MinValue)
            .ThenBy(e => e.Path)
            .ToList();

        return (attributed, null);
    }

    // Все задачи ПОЛНОГО run в одном списке: эпик + шаги + ревью + qa + финал + мерж +
    // разрез + дизайн + интервью + план + безролевые. Единый хелпер (не две копии): новая роль в run не должна молча отстать
    // в одном из мест (автор макета / linkedFiles) — обе точки берут список отсюда.
    // Полноту состава держит сторож TasksControllerTests.AllRunTasks_и_BuildPlans_НесутЗадачиКаждойРоли:
    // новая роль из TaskRoles.AllInternal или новый список в FeatureRun без строки здесь — красный тест.
    // internal — тот же шов, что у других хелперов для тестов (InternalsVisibleTo).
    // M1: design входит — иначе макеты от задач дизайнера не попадают ни в AllLinkedFiles,
    // ни в OwnerTask (карточка фичи их не показывает).
    // M8 (находка Глеба 8ad0b125, п.2): Unroled входит — состав тот же, что у ленты событий
    // (FeatureProjector.BuildEvents) и chats[] (allFeatureTasks в GetFeature): ВСЕ задачи с
    // featureId. Безролевая задача с linkedFiles на макет не должна молча выпадать из карточки.
    internal static List<TaskItem> AllRunTasks(FeatureRun run)
    {
        var all = new List<TaskItem> { run.Epic };
        all.AddRange(run.Steps);
        all.AddRange(run.Reviews);
        all.AddRange(run.Qa);
        if (run.Final is not null) all.Add(run.Final);
        if (run.Merge is not null) all.Add(run.Merge);
        all.AddRange(run.Cut);
        all.AddRange(run.Design);
        all.AddRange(run.Interview);
        all.AddRange(run.Plan);
        all.AddRange(run.Unroled);
        return all;
    }

    // linkedFiles всех задач ПОЛНОГО run. Резолв идёт от RootPath проекта эпика, поэтому
    // берём linkedFiles только из задач того же проекта (иначе файл чужого проекта дал бы
    // exists:false-шум в списке макетов). Фильтр по ProjectId применяется ВСЕГДА: эпик без
    // проекта (ProjectId=null) → проходят только задачи тоже без проекта (ветка недостижима —
    // без проекта эпика BuildMockups каталог не вызывает, см. шаг 1).
    private static List<string> AllLinkedFiles(FeatureRun run)
    {
        var epicProject = run.Epic.ProjectId;
        return AllRunTasks(run)
            .Where(t => t.ProjectId == epicProject)
            .SelectMany(t => t.LinkedFiles)
            .ToList();
    }

    // Первая (по CreatedAt) задача фичи, в linkedFiles которой есть path макета или любой из его
    // files; иначе null. Пути нормализуем (регистр/разделители): linkedFiles в сторе может
    // отличаться от пути каталога регистром или обратным слэшем. Фильтр по проекту эпика —
    // как в AllLinkedFiles: иначе макет (из проекта эпика) мог бы получить taskId/authorPersonaId
    // задачи ДРУГОГО проекта.
    private static TaskItem? OwnerTask(FeatureRun run, MockupEntry entry)
    {
        var targets = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { entry.Path };
        foreach (var f in entry.Files) targets.Add(f.Path);
        return FirstLinkingTask(run, targets);
    }

    // Тело OwnerTask (одна копия, общий с AuthorTask): первая (по CreatedAt) задача проекта
    // эпика, в linkedFiles которой есть один из targets.
    private static TaskItem? FirstLinkingTask(FeatureRun run, HashSet<string> targets)
    {
        var epicProject = run.Epic.ProjectId;
        return AllRunTasks(run)
            .Where(t => t.ProjectId == epicProject)
            .Where(t => t.LinkedFiles.Any(p => targets.Contains(NormalizeLinkedPath(p))))
            .OrderBy(t => t.CreatedAt)
            .FirstOrDefault();
    }

    // FS-B3b: автор записи (ownerTaskId). Для записки с шапкой — та же OwnerTask (author — тот,
    // кто приложил записку или её файл). Для запасного пути LinkedFiles — задача, которая
    // приложила именно этот path: запись создана из его linkedFiles, её Files — тот же путь,
    // поэтому сверка только по path записи (без «или любой из files»).
    private static TaskItem? AuthorTask(FeatureRun run, MockupEntry entry)
    {
        if (entry.Source != MockupSource.LinkedFiles) return OwnerTask(run, entry);
        return FirstLinkingTask(run, new HashSet<string>(StringComparer.OrdinalIgnoreCase) { entry.Path });
    }

    // FS-B3b: exists/branch файлов макета — ОДИН LocateManyAsync на ответ (не на файл) по main и
    // всем worktree проекта: все пути файлов слитых записей, дубли схлопнуты регистронезависимо.
    // Ответ — карта найденных (ключ — путь как передан, регистронезависимая); не найденных нет.
    // Без локатора (null) — null: вызывающий оставляет значения каталога/слияния (прежнее
    // поведение). Ключ owner — текущий владелец: проект взят GetByOwner, вызывающий — его
    // владелец (тот же ключ, что у git-гардов этого контроллера).
    private async Task<Dictionary<string, LocatedPath>?> LocateMockupFilesAsync(
        Project project, Dictionary<string, MockupEntry> merged)
    {
        if (locator is null) return null;
        var paths = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in merged.Values)
            foreach (var f in entry.Files)
                if (seen.Add(f.Path)) paths.Add(f.Path);
        var byPath = new Dictionary<string, LocatedPath>(StringComparer.OrdinalIgnoreCase);
        if (paths.Count == 0) return byPath; // пустого вызова локатора нет
        foreach (var hit in await locator.LocateManyAsync(UserId, project, paths))
            byPath[hit.Path] = hit;
        return byPath;
    }

    // Нормализация пути linkedFiles для сравнения с путями каталога: прямые слэши, без
    // ведущего «/», регистр в нижний (Windows-диск регистронезависим, Linux — нет, но
    // сравнение делаем нечувствительным, чтобы не терять совпадение).
    private static string NormalizeLinkedPath(string? p) =>
        (p ?? "").Replace('\\', '/').TrimStart('/').ToLowerInvariant();

    // ?eventsLimit= : не задан (null) → 100; строка «0» или «all» → все (int.MaxValue) — «0»
    // читается как «без лимита», а не как числовой ноль (отдельного числового 0 на wire нет:
    // параметр всегда строка); N (целое > 0) → N; прочее → 100.
    private static int ResolveEventsLimit(string? eventsLimit)
    {
        if (eventsLimit is null) return 100;
        if (eventsLimit == "all" || eventsLimit == "0") return int.MaxValue;
        if (int.TryParse(eventsLimit, out var n) && n > 0) return n;
        return 100;
    }

    // Тело POST merge (FS-XT1): решение о закрытом хвосте. "withdraw" — снять хвост и мержить,
    // "keep" — мержить, оставив сданные непринятые шаги. null или другое значение = решения нет
    // (при непустом хвосте — 409). При пустом хвосте тело не нужно вовсе: старый вызов без тела
    // работает как раньше.
    public record MergeFeatureRequest(string? Tail);

    // Мерж фичи (волна 2 «Обзор фич», POST /api/tasks/features/{featureId}/merge):
    // создаёт задачу role=merge с персоной-исполнителем DevopsExecutor и запускает её.
    // Fail-closed: 503 (подсистема выключена), 404 (нет/чужой эпик, тело { error: "Фича не найдена" }),
    // 409 (финал не принят, уже смержено/закрыто, worktree не на диске, 0 или >1 исполнителей DevOps).
    // Идемпотентна и атомарна: открытая merge-задача → вернуть её (создание сериализовано по featureId),
    // если todo — запустить, вторую не заводить.
    // FS-XT1 (разрез §8.3): закрытый хвост — сданные, но не принятые шаги — молча не мержится:
    // при непустом хвосте тело { tail: "withdraw" | "keep" } обязательно, иначе 409
    // tail_decision_required с числом шагов. «withdraw» снимает хвост одним методом стора
    // (TaskManager.WithdrawMergeTail, Origin = merge_tail), «keep» пишет в журнал merge_with_tail
    // с числом оставленных шагов. Порядок: гарды → gate → свежий снимок → решение о хвосте →
    // задача мержа. Создание задачи мержа падает (400) — снятие остаётся: решение о составе
    // фичи не зависит от того, запустился ли Марк.
    [HttpPost("features/{featureId}/merge")]
    [DenyOnDelegatedTurn("Запуск мержа фичи",
        GateTeamRun = true, AllowedDepth = McpEndpoints.RunExecutorAllowedDepth)]
    public async Task<IActionResult> MergeFeature(string featureId, [FromBody] MergeFeatureRequest? body = null)
    {
        if (features is null)
            return StatusCode(503, new { error = "Подсистема задач выключена на этом сервере" });

        // m2: нестандартный id (символы вне белого списка) → тот же 404, что у GET features/{id}
        // (одинаковый код и тело { error: "Фича не найдена" } — фронт читает error).
        if (!FeatureIdPattern.IsMatch(featureId))
            return NotFound(new { error = "Фича не найдена" });

        var run = features.Project(featureId, UserId);
        // 404 с телом: фича чужая/удалена — то же тело, что у GET features/{id} (фронт читает error).
        if (run is null) return NotFound(new { error = "Фича не найдена" });

        // «Уже смержена» (State == merged: merge Done ∧ (финал принят ∨ эпик Done)) и «закрыта»
        // (State == closed) — ПЕРЕД «финал не принят»: у закрытой фичи без принятого финала
        // причина — «закрыта», а не «финал не принят» (п.5). Частичный мерж (merge Done, финал не
        // принят, эпик открыт) → State != merged: верхний гард НЕ срабатывает (инцидент 21.10).
        if (run.State == FeatureStates.Merged)
            return Conflict(new { error = "Фича уже смержена" });
        if (run.Closed)
            return Conflict(new { error = "Фича закрыта" });

        // Финал не принят → мерж преждевременно. Устаревший финал (принят, но снимок отстаёт от
        // требований эпика — фича «История решений», шаг 2) → 409 с кодом final_stale и списком
        // отставших требований: диалог мержа показывает, что именно нужно перепринять. Текст
        // отказа — FinalStaleText (единственный текст об устаревании, тот же у гардов TaskManager).
        if (!run.Ready)
        {
            if (run.FinalStaleRequirements is { Count: > 0 } staleRequirements)
                return Conflict(new
                {
                    error = FeatureProjector.FinalStaleText(staleRequirements),
                    code = "final_stale",
                    staleRequirements,
                });
            return Conflict(new { error = "Финал не принят: мерж преждевременно" });
        }

        // Worktree фичи: непустые путь и ветка, путь на диске и числится в `git worktree list`
        // проекта (тот же предикат, что AttachWorktreeAsync) — иначе исполнитель тихо стартовал бы
        // в корне проекта. Текст 409 — без абсолютного пути хоста (п.4).
        var (gitDisabled, worktreeError) = await FeatureWorktreeErrorAsync(run.Epic);
        // п.57: подсистема Git выключена → честный 503 (как у Tasks), а не 409 «не найден».
        if (gitDisabled)
            return StatusCode(503, new { error = "Подсистема Git выключена на этом сервере" });
        if (worktreeError is not null)
            return Conflict(new { error = worktreeError });

        // Исполнитель: ровно одна персона с Specialty=DevopsExecutor, допустимая в проекте эпика.
        // Те же externalScopes, что в Create: кросс-проектная ProjectTasks-привязка не даёт ложного 409.
        // Ключ поиска и валидации — арендатор проекта эпика, а не вызывающий (остаток W3-B7,
        // разрез §3.2 строка B7): merge-задача принадлежит проекту эпика и берёт персону проекта
        // (или глобальную персону арендатора). До этой правки поиск шел «среди своих» вызывающего —
        // та же ловушка ключа, что в Create до TaskPersonaGate. Дверь мержа остаётся по вызывающему:
        // чужая фича — 404 раньше этого кода (FeatureProjector.Project по задачам вызывающего,
        // тест «РедакторНеМержитФичуАрендатора»); для владельца проекта оба ключа совпадают.
        // Проект существует и ProjectId не null: гард worktree выше вернул 409 при любом из этих.
        var tenantId = projects.GetById(run.Epic.ProjectId!)!.OwnerId!;
        var devops = personas.GetByOwner(tenantId)
            .Where(p => p.Specialty == PersonaSpecialty.DevopsExecutor)
            .Where(p =>
            {
                var scopes = bindings.BuildExternalTaskScopes(tenantId, p);
                return TaskPersonaValidator.Error(personas, tenantId, p.Id,
                    taskProjectId: run.Epic.ProjectId, externalScopes: scopes, spheres: spheres) is null;
            })
            .ToList();

        if (devops.Count == 0)
            return Conflict(new { error = "Нет исполнителя DevOps: задайте персона с специальностью DevopsExecutor" });
        if (devops.Count > 1)
            return Conflict(new { error = "Несколько исполнителей DevOps: уточните, кто ведёт мерж" });

        var persona = devops[0];

        // m1: основная ветка проекта (текущая ветка корня) — для шаблона постановки; null — git не дал.
        var mainBranch = await ResolveMainBranchAsync(run.Epic);

        // Создание идемпотентно и атомарно: два конкурентных POST сериализуем по featureId,
        // иначе оба увидят «merge-задачи нет» и заведут две (два исполнителя на одном worktree).
        var gate = MergeGates.GetOrAdd(featureId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync();
        try
        {
            // Идемпотентность: merge-задача уже есть (свежий снимок — после gate).
            var freshRun = features.Project(featureId, UserId);
            var existing = freshRun?.Merge;
            if (existing is not null)
            {
                // п.2/п.73: merge-задача закрыта (Done) в окне между снимком и гейтом → 409: дубль
                // не проходит (верхний гард смотрел на устаревший снимок). Текст отличен от верхнего
                // гарда («Фича уже смержена»), чтобы тест гонки различал, какая ветка сработала.
                // Частичный мерж (merge Done при State != merged) сюда не доходит: верхний гард
                // «!run.Ready → Финал не принят» (921) отсекает его раньше (§7.8) — ветка «создать
                // новую» была мёртвой и убрана, чтобы код не обещал несуществующую обработку.
                if (existing.Status == TaskItemStatus.Done)
                    return Conflict(new { error = "Фича смержена во время мержа" });
                // Открыта (todo/inProgress): если todo — запускаем исполнителя; возвращаем
                // актуальную задачу (п.6: та же форма, что и ветка создания — с ClaudeStartedAt,
                // если запуск прошёл).
                if (existing.Status == TaskItemStatus.Todo)
                {
                    try
                    {
                        existing = await executor.ExecuteAsync(existing, auto: false, null, UserId);
                    }
                    catch (InvalidOperationException ex)
                    {
                        return BadRequest(new { error = ex.Message });
                    }
                }
                // Ответ — хранимая задача идемпотентной ветки: та же маска чужих приватных чатов
                // в копии, что во всех write-ответах (S2d-4i).
                return Ok(TaskView.MaskForeignChats(TaskView.CopyOf(existing), sessions, projects, ChatAudience.Viewer(UserId)));
            }

            // Решение о закрытом хвосте (§8.3): хвост не пуст и решения нет → 409 с числом шагов,
            // мерж без явного выбора не идёт. Ключи — из свежего снимка после gate (тот же учёт,
            // что показал их фронту): снимок, который видел фронт, под локом не читается.
            // При пустом хвосте решения не требуют: тело игнорируется, вызов без тела работает как раньше.
            var tailKeys = freshRun?.ClosedTailKeys ?? [];
            var tail = body?.Tail?.Trim();
            if (tailKeys.Count > 0 && tail is not ("withdraw" or "keep"))
                return Conflict(new
                {
                    error = $"Нужно решение о закрытом хвосте: {tailKeys.Count} сданных непринятых шагов. "
                        + "tail: \"withdraw\" — снять и мержить, \"keep\" — мержить с хвостом.",
                    code = "tail_decision_required",
                    tailSteps = tailKeys.Count,
                });

            if (tailKeys.Count > 0 && tail == "withdraw")
            {
                var res = tasks.WithdrawMergeTail(featureId, tailKeys, UserId);
                // События по каждой снятой задаче и по эпику: его процент и лента шагов изменились,
                // страница фичи обязана пересчитаться, как на любой мутации (образец — SetFeatureHold).
                foreach (var t in res.Withdrawn)
                    await broadcaster.ToTaskBoard(UserId, t.ProjectId,
                        new TaskChangedMessage("updated", t), sessions, projects);
                if (res.Withdrawn.Count > 0)
                    await broadcaster.ToTaskBoard(UserId, run.Epic.ProjectId,
                        new TaskChangedMessage("updated", run.Epic), sessions, projects);
                // Состояние фичи изменилось между снимком выше и замком стора: у части шагов
                // появился живой виток или вердикт — они больше не закрытый хвост, и снятие к ним
                // не применялось (живую работу кнопка не трогает, §8.3). Мерж с составом, отличным
                // от решённого человеком, не идёт: 409 с машинным кодом вместо молчаливой лжи;
                // уже снятое остаётся снятым, решение — по свежему состоянию (фронт перечитает).
                if (res.NotAppliedKeys.Count > 0)
                    return Conflict(new
                    {
                        error = $"Снятие не применено: {res.NotAppliedKeys.Count} из {tailKeys.Count} шагов "
                            + "перестали быть закрытым хвостом (у них появился живой виток или вердикт). "
                            + "Мерж не начат — решите заново по текущему состоянию.",
                        code = "tail_withdraw_not_applied",
                        tailSteps = res.NotAppliedKeys.Count,
                    });
            }
            else if (tailKeys.Count > 0)
            {
                // «keep» — тоже решение, и оно должно быть видно: одна запись журнала с числом
                // оставленных шагов. Снятие отдельной записи не требует: оно видно по verdict
                // с Origin = merge_tail на каждом снятом шаге. Сбой журнала наружу не летит
                // (глотаёт сам стор), как и остальной журнал.
                journal?.Append(UserId, featureId, new FeatureJournalEntry
                {
                    At = DateTime.UtcNow,
                    Kind = "merge_with_tail",
                    TaskId = run.Epic.Id,
                    TailSteps = tailKeys.Count,
                });
            }

            // Создаём задачу merge: FeatureId, ProjectId, WorktreePath/WorktreeBranch — из эпика.
            // Description — самодостаточный шаблон постановки (исход/цель, push, конфликт, критерий, уборка).
            // ProjectId! — здесь не null: гард worktree (FeatureWorktreeErrorAsync) выше уже вернул 409,
            // если у эпика нет проекта.
            var req = new CreateTaskRequest(
                Title: $"Мерж фичи: {run.Epic.Title}",
                Description: BuildMergeDescription(run, projects.GetById(run.Epic.ProjectId!)?.RootPath, mainBranch),
                FeatureId: featureId,
                Role: TaskRoles.Merge,
                PersonaId: persona.Id,
                Assignee: TaskItemAssignee.Claude,
                WorktreePath: run.Epic.WorktreePath,
                WorktreeBranch: run.Epic.WorktreeBranch,
                // Мерж ставит человек по кнопке: он и создатель (автозапуск возобновления наследует его)
                CreatedByActorUserId: UserId);

            TaskItem task;
            try
            {
                task = tasks.Create(run.Epic.ProjectId, UserId, req);
            }
            catch (InvalidOperationException ex)
            {
                return BadRequest(new { error = ex.Message });
            }

            await broadcaster.ToTaskBoard(UserId, task.ProjectId, new TaskChangedMessage("created", task), sessions, projects);

            // Возвращаем задачу ПОСЛЕ запуска: ClaudeStartedAt/статус подтверждают, что исполнитель стартовал.
            TaskItem started;
            try
            {
                started = await executor.ExecuteAsync(task, auto: false, null, UserId);
            }
            catch (InvalidOperationException ex)
            {
                return BadRequest(new { error = ex.Message });
            }

            // Та же маска в копии ответа, что в идемпотентной ветке выше (S2d-4i).
            return Ok(TaskView.MaskForeignChats(TaskView.CopyOf(started), sessions, projects, ChatAudience.Viewer(UserId)));
        }
        finally
        {
            gate.Release();
            // Не снимаем запись из MergeGates (осознанно, отменяет минор п.42 «MergeGates растёт»):
            // один SemaphoreSlim на фичу живёт до рестарта процесса, цена — десятки объектов.
            // Снятие записи из словаря давало параллельные критические секции (два запроса на
            // разных экземплярах гейта) и дубль merge-задачи; идемпотентность держит свежий снимок
            // features.Project ПОСЛЕ gate, гейт лишь сериализует создание, а не гарантирует «один в секции».
        }
    }

    // Причина, по которой worktree фичи непригоден для мержа (null — годен). Тот же предикат,
    // что AttachWorktreeAsync (SessionManager): путь непустой, на диске и числится в
    // `git worktree list` проекта — иначе чат-исполнитель не привяжется к дереву и тихо
    // стартовал бы в корне проекта. Текст 409 — без абсолютного пути хоста (п.4).
    // Возврат (gitDisabled, reason): gitDisabled=true → честный 503 (подсистема Git выключена,
    // п.57, как у Tasks), иначе reason — текст 409 (null — worktree годен).
    private async Task<(bool GitDisabled, string? Reason)> FeatureWorktreeErrorAsync(TaskItem epic)
    {
        if (string.IsNullOrWhiteSpace(epic.WorktreePath)) return (false, "Worktree фичи не задан");
        if (string.IsNullOrWhiteSpace(epic.WorktreeBranch)) return (false, "Ветка фичи не задана");
        // п.56: у эпика нет проекта (личная задача) → 409, а не ArgumentNullException из GetById(null).
        if (epic.ProjectId is null) return (false, "Worktree фичи не найден");
        if (projects.GetById(epic.ProjectId) is not { } project) return (false, "Worktree фичи не найден");
        // п.56: некорректный путь (недопустимые символы) → 409, а не 500 из Path.GetFullPath.
        string path;
        try
        {
            path = Path.GetFullPath(epic.WorktreePath.Trim());
        }
        catch (Exception)
        {
            return (false, "Worktree фичи не найден");
        }
        if (!Directory.Exists(path)) return (false, "Worktree фичи не найден");
        // п.54: гард принимает корень проекта как worktree (WorktreePath = RootPath) — запрещаем:
        // иначе «мерж в основную ветку» происходил бы в том же дереве, что и исход.
        if (PathNormalizer.NormalizePath(path) == PathNormalizer.NormalizePath(project.RootPath))
            return (false, "Worktree фичи совпадает с корнем проекта");
        // п.57: подсистема Git выключена → честный 503 (как у Tasks), а не 409 «не найден».
        if (git is null) return (true, null);
        var wanted = PathNormalizer.NormalizePath(path);
        IReadOnlyList<GitWorktreeInfo> list;
        try
        {
            // п.53: сбой git (worktree list) → 409 с честной причиной, не 500 (как AttachWorktreeAsync).
            list = await git.WorktreeListAsync(UserId, project.RootPath);
        }
        catch (Exception)
        {
            return (false, "Не удалось прочитать git worktree list проекта");
        }
        if (!list.Any(w => PathNormalizer.NormalizePath(w.Path) == wanted))
            return (false, "Worktree фичи не найден");
        return (false, null);
    }

    // W4-5 (п.5.1): проверенное дерево эпика для чтения каталога макетов. Предикат — общий
    // с W4-5B2: GitService.VerifiedFeatureTreeAsync (тот же, что FeatureWorktreeErrorAsync/
    // AttachWorktreeAsync). Не прошёл проверку — дерева нет (null): каталог читает main, как
    // раньше. В отличие от гарда мержа — не 409: отсутствие дерева здесь фолбэк, а не ошибка.
    // Ветка эпика не требуется: для чтения дерева она не нужна. Git выключен (null) или сбой
    // git — fail-closed, main (не 500).
    private async Task<string?> FeatureTreePathAsync(TaskItem epic, Project project)
    {
        if (git is null) return null;
        return await git.VerifiedFeatureTreeAsync(UserId, project.RootPath, epic.WorktreePath);
    }

    // m1: основная ветка проекта — текущая ветка корня (git symbolic-ref). null — git выключен,
    // корень не репо, detached HEAD или сбой git: шаблон тогда пишет «обычно master» без жёсткого имени.
    private async Task<string?> ResolveMainBranchAsync(TaskItem epic)
    {
        if (git is null || epic.ProjectId is null) return null;
        var project = projects.GetById(epic.ProjectId);
        if (project is null) return null;
        try
        {
            return await git.CurrentBranchAsync(UserId, project.RootPath);
        }
        catch
        {
            return null;
        }
    }

    // Шаблон постановки merge-задачи (M1): самодостаточный — исход/цель, push, конфликт, критерий, уборка.
    // Названия ветки и пути worktree подставляются из эпика; основное рабочее дерево (корень проекта,
    // куда мержим) — абсолютный путь (п.40; прецедент TeamImplementPrompts: путь дерева в постановке).
    private static string BuildMergeDescription(FeatureRun run, string? projectRoot, string? mainBranch)
    {
        var branch = string.IsNullOrWhiteSpace(run.Epic.WorktreeBranch) ? "ветку фичи" : run.Epic.WorktreeBranch;
        var worktree = string.IsNullOrWhiteSpace(run.Epic.WorktreePath) ? "worktree фичи" : run.Epic.WorktreePath;
        var mainTree = string.IsNullOrWhiteSpace(projectRoot) ? "корень проекта" : projectRoot;
        // m1: основная ветка — из git (текущая ветка корня проекта); если неизвестна — честно
        // «основная ветка проекта (обычно master)», без жёсткого master в команде.
        var target = string.IsNullOrWhiteSpace(mainBranch)
            ? "основную ветку проекта (в этом проекте обычно master)"
            : $"основную ветку проекта «{mainBranch}»";
        return string.Join("\n",
            $"Смержить ветку фичи «{branch}» в {target} в основном рабочем дереве проекта; исход — worktree фичи {worktree}.",
            $"Основное рабочее дерево (сюда мержим): {mainTree}.",
            "Предусловие: финал фичи принят (проверено сервером).",
            "Push НЕ делать — только локальный мерж.",
            "При конфликте не разрешать молча: остановиться и доложить в отчёте задачи, что именно конфликтует.",
            "После успешного мержа проверить git log/сборку по кратким критериям проекта. Эпик не закрывать: фичу закрывает человек.",
            "Worktree и ветки не удалять — уборка по слову человека.");
    }

    // Семафоры создания merge-задач по featureId: статика, т.к. контроллер transient (по одному на запрос).
    // Запись НЕ убирается в finally (осознанно, отменяет минор п.42): один SemaphoreSlim на фичу живёт
    // до рестарта процесса (цена — десятки объектов). Снятие записи давало параллельные критические секции
    // и дубль merge-задачи; идемпотентность (свежий снимок после gate) держит корректность, гейт — сериализация.
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> MergeGates = new();

    // Внутренний REST-адаптер stdio-ветки отката (B4 фичи «Персоны заводят фичи сами»):
    // node mcp/tasks-server POST'ит сюда под сервисным токеном, X-Caller-Session-Id шлёт
    // на каждый вызов. Гейты вызова и сага — тот же InvokeAsync FeatureStartService, что у
    // HTTP MCP-двери (/mcp/tasks/{sessionId}): второй реализации нет по построению. Вызов
    // без чата-вызывателя (браузер) или из чата без персоны — отказ до записи: метод персон,
    // человеческие REST/SignalR-пути старта не заводим.
    [HttpPost("start-feature")]
    public async Task<IActionResult> StartFeature([FromBody] JsonObject body)
    {
        // Подсистема tasks выключена → регистрация FeatureStartService не шла: честный 503, не 500
        if (featureStarts is null)
            return StatusCode(503, new { error = "Подсистема задач выключена — старт фичи недоступен" });

        // Сессия-вызывающая обязательна, живая и принадлежит владельцу токена: ключ узнавания
        // «кто зовёт» для метода персон. Браузер заголовок не ставит — отказ до записи.
        var callerSessionId = Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault();
        var callerSession = callerSessionId is not null && sessions.GetById(callerSessionId) is { } cs
            && sessions.ResolveOwnerId(cs) == UserId ? cs : null;
        if (callerSession is null)
            return BadRequest(new { error = FeatureStartService.StartFeatureNotACallerToolText });

        // Персона из сессии вызова: её составит сервер, клиентские значения не принимаются.
        // Резолв — единственная точка И-1 (ResolvePersona), не инлайн personas.Get по вызывающему;
        // null — чат без персоны: сервис отклонит до записи (caller_not_allowed).
        var callerPersona = callerSession.PersonaId is not { } pid ? null
            : access?.ResolvePersona(UserId, pid, ProjectRight.Read) is { } scope
                ? personas.Get(pid, scope.TenantOwnerId)
                : null;

        // Всё ниже — общий вход с HTTP-дверью: гейты (анти-рекурсия, запрещённые аргументы)
        // и сага. Отказ — 400 с error: stdio-обёртка покажет текст модели.
        var outcome = await featureStarts.InvokeAsync(
            UserId, callerSession, callerPersona,
            body.Select(kv => kv.Key).ToList(),
            OptionalString(body, "projectId") ?? "",
            OptionalString(body, "title") ?? "",
            OptionalString(body, "briefText"),
            OptionalString(body, "briefNoteId"),
            OptionalString(body, "preferredRoute"));
        if (!outcome.Ok)
            return BadRequest(new { error = outcome.Error });

        return Ok(FeatureStartService.ResponseBody(outcome));
    }

    // Значение строкового поля тела или null: не-строковое значение и отсутствие — null.
    private static string? OptionalString(JsonObject body, string name) =>
        body[name] is System.Text.Json.Nodes.JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    // Запустить выполнение задачи Claude-ом (кнопка «Выполнить с Claude»)
    [HttpPost("{taskId}/execute")]
    // Анти-рекурсия: раньше жила в составе инструментов (env TASKS_EXECUTE), из-за чего
    // чередование обычного и делегированного хода перезапускал процесс CLI со всеми MCP.
    // Квота «Командной реализации» (AllowInTeamImplement) снята вместе с бюджетом итерации
    // (фича «Снять бюджетные лимиты», 12.12.2026): остался ЧИСТЫЙ гейт состояний
    // (GateTeamRun = TryConsumeTeamImplementRun: Stopped, неподтверждённый план,
    // ожидающее решение) — без списаний и возвратов.
    // Ход-реакция на доклад исполнителя запускать может: запрет снят решением владельца
    // (мешал и пользы не давал), цикл «доклад → запуск → доклад» останавливает «Стоп».
    [DenyOnDelegatedTurn("Запуск задачи на исполнение",
        GateTeamRun = true, AllowedDepth = McpEndpoints.RunExecutorAllowedDepth)]
    public async Task<IActionResult> Execute(string taskId)
    {
        var task = tasks.GetById(taskId);
        if (task is null) return NotFound();
        // Запуск исполнителя — право RunTurn по проекту задачи (F2-T1): оно открыто редактору
        // с S2a-10, читателю — нет (403 project_scope «нет права вести ход»). Сам вызов
        // исполнителя остаётся под owner'ом задачи: порождённый ход принадлежит владельцу
        // записи, а не тому, кто нажал кнопку (TaskExecutionService).
        if (TaskActionDenied(task, ProjectRight.RunTurn) is { } denied) return denied;

        try
        {
            // Кнопка в UI: сессии-вызывателя нет — после успешного запуска поля сбрасываются; на идущей
            // задаче запуск отказывает раньше записи, поле запустившего не затирается
            var callerSessionId = Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault();
            var callerSession = callerSessionId is not null && sessions.GetById(callerSessionId) is { } cs
                && sessions.ResolveOwnerId(cs) == UserId ? cs : null;
            if (FeatureChatDoor.DenyPrivateForHeader(sessions, callerSessionId, FeatureChatDoor.TargetFeature(task)) is { } privateChat)
                return Conflict(new { error = privateChat, code = FeatureChatDoor.PrivateChatCode });
            if (callerSession is not null
                && FeatureChatDoor.DenyReason(tasks, FeatureChatDoor.Snapshot(sessions, UserId), UserId, callerSession.Id,
                    FeatureChatDoor.TargetFeature(task)) is { } bound)
                return Conflict(new { error = bound, code = FeatureChatDoor.DeniedCode });
            // Актор: из реестра идущего хода чата-вызывателя (F-1). Молчание реестра (в этом чате
            // сейчас нет хода) не делает вызов безымянным: человек с JWT этого запроса — сам
            // инициатор и владелец задачи (проверено выше). После О2 финального ревью
            // «Общих проектов» безымянный актор общего проекта не имеет ни одного права —
            // без имени исполнитель не мог бы ни закрыть свою задачу, ни поставить сторожа.
            var actor = callerSession is null ? null : sessions.GetTurnActor(callerSession.Id, UserId);
            var started = await executor.ExecuteAsync(task, auto: false,
                new ExecutorLauncher(callerSession?.Id, callerSession?.PersonaId),
                string.IsNullOrEmpty(actor) ? UserId : actor);
            // Кнопка «Выполнить с Claude» на задаче участника: в ответ уходит хранимая задача,
            // её чат-источник — приватный чат участника. Копия с маской (S2d-4i), как в PUT/GET;
            // состав полей — по роли вызывающего (S2c-9), как в PUT.
            return Ok(TaskView.MaskForeignChats(TaskView.ForWrite(started, UserId), sessions, projects, ChatAudience.Viewer(UserId)));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }
    }

    // Предгейт шага (NC-P1b): прогон проверок в дереве шага, результат с sha коммита пишется
    // в задачу — его видит ревьюер; закрытие шага (tasks_complete и PUT) он не блокирует.
    // Вызов синхронный: ответ — когда проверки кончились.
    // 409 — прогон не применим или не состоялся, текст отказа в error
    [HttpPost("{taskId}/pregate")]
    public async Task<IActionResult> RunPregate(string taskId, CancellationToken ct)
    {
        if (pregate is null) return StatusCode(503, new { error = "Предгейт недоступен." });
        var callerSessionId = Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault() ?? "";
        var outcome = await pregate.RunAsync(UserId, taskId, callerSessionId, ct);
        return outcome.Status switch
        {
            TaskPregateStatus.Recorded => Ok(new { green = outcome.Record!.Green, outcome = outcome.Record.Outcome, sha = outcome.Record.Sha, text = outcome.Text, record = outcome.Record }),
            TaskPregateStatus.NotFound => NotFound(),
            TaskPregateStatus.Disabled => StatusCode(503, new { error = outcome.Text }),
            _ => Conflict(new { error = outcome.Text }),
        };
    }

    // ─── S-AP (пункт 4): решение по результату этапа ────────────────────────────────────
    // Единственный писатель решения (StageDecision) — человек: MCP-инструмента нет,
    // tasks_update/tasks_complete полей решения не несут, Verification согласованием не
    // считается. Сервисный токен отклоняется (решение принимает человек, как у hold).
    // Право — FeatureOwnerGate: решение по результату этапа фичи — фичевое поле, только
    // владелец проекта (тот же предикат, что у двери правки). Версия/CAS — внутри
    // TaskManager.DecideStageResult (устаревшая версия → 409 stale_version).
    public record StageDecisionRequest(int Version, string? Decision, string? Comment);

    [HttpPost("{taskId}/stage-decision")]
    public async Task<IActionResult> DecideStage(string taskId, [FromBody] StageDecisionRequest? req)
    {
        if (IsServiceToken)
            return StatusCode(403, new { error = "Решение по результату этапа принимает только человек" });
        var task = tasks.GetById(taskId);
        if (task is null) return NotFound(new { error = "Задача не найдена" });
        // Фичевое решение — только владелец проекта (единый предикат с дверью правки).
        if (!FeatureOwnerGate.IsOwnerOf(access, UserId, task))
            return StatusCode(403, new { error = FeatureOwnerGate.DeniedText, code = FeatureOwnerGate.ErrorCode });
        if (req?.Decision is not { } decision)
            return BadRequest(new { error = "Нужно decision: approved | returned | superseded" });

        // Валидация решения/комментария/автора — внутри DecideStageResult (400-семантика).
        TaskManager.StageDecisionApply applied;
        try
        {
            var result = tasks.DecideStageResult(taskId, req.Version, decision, req.Comment, UserId);
            if (result is null) return NotFound(new { error = "Задача не найдена" });
            applied = result;
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }

        if (applied.Outcome == TaskManager.StageDecisionOutcomes.Stale)
            return Conflict(new
            {
                error = "Версия результата устарела или решение уже принято — обновите карточку",
                code = "stale_version",
            });

        // Доработочный ход: задача возвращена на доработку — комментарий уходит в её
        // LinkedSessionId (вертикаль Tasks не видит SessionManager — ход шлёт дверь).
        // Чат мог быть удалён: SendOrEnqueueAsync на неизвестной сессии бросает — ход
        // шлём только в живую сессию, иначе решение уже записано и не должно падать в 500.
        if (applied.Outcome == TaskManager.StageDecisionOutcomes.Applied
            && decision == StageDecisionStates.Returned
            && applied.Task.LinkedSessionId is { } reworkSessionId
            && sessions.GetById(reworkSessionId) is not null)
        {
            await sessions.SendOrEnqueueAsync(reworkSessionId,
                $"Результат этапа «{applied.Task.Title}» возвращён на доработку "
                + $"(версия {req.Version}). Комментарий: {req.Comment?.Trim()}",
                senderUserId: UserId);
        }

        // SA1 (дефект Д1): «Согласовать» plan-задачу штаб-фичи режима task — то же решение
        // человека по версии плана, что и «Запустить» на карточке (хаб): продолжение
        // выполняет ОДНА функция TeamDecisionService.ContinueAfterPlanApprovedAsync —
        // гасит карточку, ставит ApprovedPlanVersion, расширяет бюджет M1, раздаёт волну
        // под claim'ом «карточка+версия» (I1: не больше одной раздачи на карточку+версию,
        // R-SA1 B1; Applied — первый клик, Unchanged — повтор после сбоя раздачи либо
        // проигравшая гонка дверей).
        // Исход — поля continuation/continuationReason (поля task/outcome прежние);
        // Stale отсеялся выше (409), здесь продолжения нет. Фича без штаба — SA2:
        // ContinuePlanApprovedNoStaffAsync (один ход в ключевой чат); не plan-артефакт
        // штаб-фичи — none/not_plan (внутрь функции функция и классифицирует, дверь ищет
        // только штаб, чтобы не звать её зря).
        var continuation = PlanContinuationOutcomes.None;
        string? continuationReason = (string?)null;
        if (decision == StageDecisionStates.Approved
            && applied.Outcome is TaskManager.StageDecisionOutcomes.Applied
                or TaskManager.StageDecisionOutcomes.Unchanged)
        {
            var stab = FindStaffSessionForTask(applied.Task);
            var cont = stab is null
                ? await ContinuePlanApprovedNoStaffAsync(applied.Task, req.Version)
                : await sessions.ContinueAfterPlanApprovedAsync(
                    stab.Id, applied.Task.Id, req.Version, actorUserId: UserId);
            continuation = cont.Outcome;
            continuationReason = cont.Reason;
        }

        await broadcaster.ToTaskBoard(UserId, applied.Task.ProjectId,
            new TaskChangedMessage("updated", applied.Task), sessions, projects);
        return Ok(new
        {
            task = TaskView.MaskForeignChats(TaskView.ForWrite(applied.Task, UserId),
                sessions, projects, ChatAudience.Viewer(UserId)),
            outcome = applied.Outcome,
            continuation,
            continuationReason,
        });
    }

    // SA1: чат-штаб фичи задачи — тот же предикат, что у TeamWaveService.FindStabForFeature:
    // источник — чат-источник задачи (координатор заводит plan-задачу из своего чата),
    // фолбэк — обход штабов по FeatureId. null — у фичи нет штаба (SA2: ход в ключевой чат).
    private Session? FindStaffSessionForTask(TaskItem task)
    {
        if (task.FeatureId is null) return null;
        if (task.SourceSessionId is { } stabId && sessions.GetById(stabId) is { } stab
            && stab.TeamImplement?.FeatureId == task.FeatureId)
            return stab;
        return sessions.GetTeamImplementSessions()
            .FirstOrDefault(s => s.TeamImplement?.FeatureId == task.FeatureId);
    }

    // SA2: тексты продолжения без штаба — рядом с текстом «returned» (тот же DecideStage).
    // Плашка служебной отметки в ленте ключевого чата (тот же приём, что у «Напоминание
    // исполнителю» — сырой текст отметки прячется за плашкой).
    internal const string NoStaffPlanApprovedStaffNote = "Продолжение без штаба: план согласован";

    // Ход в ключевой чат: ровно один на версию plan-задачи (дедуп — отметка в истории).
    internal static string NoStaffPlanApprovedTurnText(TaskItem task, int version) =>
        $"План «{task.Title}» версии {version} согласован владельцем — раздавай шаги по плану";

    // SA2-доработка (R-SA2): запись гейта «один ход на версию» — см. ContinuePlanApprovedNoStaffAsync.
    // Гейт не удаляется из реестра: записей не больше, чем «чат × plan-задача × версия»,
    // а снимание SemaphoreSlim под ожидающим повтором — гонка; экономия не оправдана.
    private sealed class NoStaffSendGate
    {
        public readonly SemaphoreSlim Gate = new(1, 1);
        // Факт отправки хода ЭТИМ ключом. Читается после взятия гейта — Release/WaitAsync
        // упорядочивают память; volatile — страховка от переупорядочивания компилятором.
        public volatile bool Sent;
    }

    // Ключ записи — «чат|plan-задача|версия»: идентификаторы уникальны, коллизий между
    // чатами и тестами нет.
    private static readonly ConcurrentDictionary<string, NoStaffSendGate> NoStaffSendGates = new();

    // SA2 (фича без штаба): «Согласовать» plan-задачу — решение записано, а раздачи волны
    // (WaveStarter) у такой фичи нет: ключевой чат должен узнать и раздать шаги. Ветка
    // входу только когда штаба нет (FindStaffSessionForTask == null — нигде нет чата с
    // TeamImplement этой фичи, поэтому и у ключевого чата штаба нет). Ключевой чат —
    // чат-источник эпика, но человеческий путь: владение разрешается ВМЕСТЕ с видимостью
    // для фактического вызывающего (принятый примитив GetOwnedVisible = GetOwned +
    // SessionAccess.CanSee), а не только арендатором, как у машинного FeatureWorkflowReportService.
    //
    // «На версию — один ход»: дедуп держит СЛУЖЕБНАЯ ОТМЕТКА в истории ключевого чата —
    // AppendStoredOnceAsync под локом истории чата (ключ stage-approved:{taskId}:v{N}).
    // Отметка — StoredUserMessage со staffNote (в ленте — компактная плашка; новый вид
    // StoredMessage не заводим — белый список PERSISTED_KINDS на фронте). Сбой отправки
    // записанного решения в 500 не превращает: лог, refused/failed — повторного хода
    // нет (человек видит причину — SA3 — и пишет в чат сам).
    //
    // SA2-доработка (R-SA2): отметка доказывает лишь «решение записано», НЕ «ход отправлен».
    // Гейт на ключ ставит одновременные запросы в очередь: повтор ждёт конца ПЕРВОЙ отправки
    // и на Duplicate отвечает по факту отправки (Sent), а не по одной отметке: отправлен —
    // already, не отправлен (сбой, первая отправка ещё шла до гейта, перезапуск процесса
    // между отметкой и отправкой) — refused/failed. Отметка при сбое НЕ снимается:
    // исключение не доказывает недоставку (могло встать в очередь), снятие дало бы второй
    // ход. Состояние Sent — в памяти: после перезапуска отправка не подтверждена, повтор
    // получает отказ и не заявляет «работа идёт».
    private async Task<PlanContinuation> ContinuePlanApprovedNoStaffAsync(
        TaskItem task, int version)
    {
        // Ход должен только plan-задаче фичи; прочим задачам прежнему ответу нет причины.
        if (task.Role != TaskRoles.Plan || task.FeatureId is not { } featureId)
            return new PlanContinuation(PlanContinuationOutcomes.None, PlanContinuationReasons.NoStaff);
        var epic = tasks.GetById(featureId);
        // У фичи нет чата-источника — будить ключевой чат нечем: прежний ответ (no_chat —
        // только когда чат-источник БЫЛ, а доставить в него уже нельзя).
        if (epic is null || epic.SourceSessionId is not { Length: > 0 } sourceId)
            return new PlanContinuation(PlanContinuationOutcomes.None, PlanContinuationReasons.NoStaff);
        // Личность вызывающего берётся из штатного контекста запроса (JWT sub запроса): ключ
        // арендатора (epic.OwnerId) и личность вызывающего — разные вещи, одно другим не
        // подменяются. Видимость ключевого чата — для фактического вызывающего:
        // GetOwnedVisible = владение (GetOwned) + SessionAccess.CanSee; чужой или приватный
        // чат неотличим от «чата нет» (None/NoChat). Проверка — ДО любой записи отметки
        // и до отправки хода; принадлежность ожидаемому проекту — прежняя сверка.
        var caller = UserId;
        // Ключевой чат удалён, вызывающему не виден или принадлежит другому проекту.
        if (sessions.GetOwnedVisible(sourceId, caller) is not { } chat
            || !string.Equals(chat.ProjectId ?? "", epic.ProjectId ?? "", StringComparison.Ordinal))
            return new PlanContinuation(PlanContinuationOutcomes.None, PlanContinuationReasons.NoChat);

        // Гейт на ключ «чат|plan-задача|версия» (R-SA2): повтор не отвечает по одной
        // отметке, пока первая отправка не закончилась.
        var sendGate = NoStaffSendGates.GetOrAdd($"{chat.Id}|{task.Id}|{version}", _ => new NoStaffSendGate());
        await sendGate.Gate.WaitAsync();
        try
        {
            // Ключ дедупа: taskId+версия. Разделители HTML-комментария — чтобы «v1»
            // (Contains — подстрока) не матчил «v10».
            var marker = $"<!-- stage-approved:{task.Id}:v{version} -->";
            var stored = new StoredUserMessage(
                $"План «{task.Title}» версии {version} согласован владельцем — продолжение без штаба: {marker}",
                auto: true,
                timestamp: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                delegationTaskId: task.Id,
                staffNote: NoStaffPlanApprovedStaffNote);
            var live = new UserMessageMessage(stored.Text, null, null, true,
                Timestamp: stored.Timestamp, DelegationTaskId: task.Id, StaffNote: stored.StaffNote);
            AppendStoredOnceResult written;
            try
            {
                written = await sessions.AppendStoredOnceAsync(chat.Id, stored, live,
                    m => m is StoredUserMessage u && u.DelegationTaskId == task.Id
                        && u.Text.Contains(marker, StringComparison.Ordinal));
            }
            catch (Exception ex)
            {
                log?.LogError(ex, "Продолжение без штаба (plan-задача {TaskId}, v{Version}): "
                    + "запись отметки в чат {Chat} не удалась", task.Id, version, chat.Id);
                return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
            }
            // Отметка уже в истории (проигравшая гонка, повторный клик/доставка или прежний
            // экземпляр процесса до перезапуска). Отметка доказывает лишь «решение записано» —
            // already даём только по факту отправки (R-SA2): отправлен → already; не
            // отправлен (сбой, перезапуск между отметкой и отправкой) → refused/failed, без
            // повторной отправки: исключение недоставку не доказывает.
            if (written == AppendStoredOnceResult.Duplicate)
                return sendGate.Sent
                    ? new PlanContinuation(PlanContinuationOutcomes.Already, null)
                    : new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
            // Чат исчез между проверкой и записью — продолжать некуда.
            if (written == AppendStoredOnceResult.NotFound)
                return new PlanContinuation(PlanContinuationOutcomes.None, PlanContinuationReasons.NoChat);

            // Отметку добавили ЭТЫМ вызовом — только он и шлёт ход (как ветка «returned»,
            // senderUserId: человек-вызывающий, принявший решение).
            try
            {
                await sessions.SendOrEnqueueAsync(chat.Id, NoStaffPlanApprovedTurnText(task, version),
                    senderUserId: caller);
            }
            catch (Exception ex)
            {
                // Решение и отметка остаются: крах после отметки не даёт второго хода.
                // Ответ честный: отправка не состоялась — ни already, ни повтора (R-SA2).
                log?.LogError(ex, "Продолжение без штаба (plan-задача {TaskId}, v{Version}): "
                    + "ход в чат {Chat} не отправлен — отметка осталась, повтора нет", task.Id, version, chat.Id);
                return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
            }
            sendGate.Sent = true;
            return new PlanContinuation(PlanContinuationOutcomes.Started, null);
        }
        finally
        {
            sendGate.Gate.Release();
        }
    }

    // Б20d (разрез §14.4): ребёнку — только его задачи (созданные им); чужая — 403. Порядок тот же,
    // что у TaskDeleteDenied: отсутствие — 404 раньше авторства.
    [ChildAllowed]
    [ChildRequiresProfile] // удаление задачи: DenyAll-ребёнку закрыта гейтом до тела (ADR-041 ред. 9)
    [HttpDelete("{taskId}")]
    public async Task<IActionResult> Delete(string taskId)
    {
        var task = tasks.GetById(taskId);
        if (task is null) return NotFound();
        if (ChildSubjectAccess.IsChild(HttpContext, UserId) && !ChildTaskScope.IsOwnTask(task, UserId))
            return ChildTaskScope.ForeignTask();
        // Удаление необратимо: автор задачи или её владелец (F2-T1, по образцу чатов).
        if (TaskDeleteDenied(task) is { } denied) return denied;

        // W4-HOLD-N (хвост R-N п.3): страховка на любой двери удаления: эпик возвращает
        // замороженные сроки своим шагам, шаг на паузе — срок собственному чату. До удаления:
        // после него задачи в реестре нет, и путь возврата срока для её чата больше не выполнится.
        executor.RestoreFrozenChatsBeforeDelete(task);
        tasks.Delete(taskId);
        // Адресат — владелец записи: удалил чужую задачу её автор (редактор) — полную карточку
        // получает арендатор, группа проекта — проекцию участника.
        await broadcaster.ToTaskBoard(task.OwnerId!, task.ProjectId, new TaskChangedMessage("deleted", task), sessions, projects);
        return NoContent();
    }
}

public record GenerateDescriptionRequest(string Title, string? ProjectId = null);
public record GenerateSubtasksRequest(string Title, string? Description = null, string? ProjectId = null);
public record ClassifyTaskRequest(string Title, string? Description = null, string? ProjectId = null);
public record NormalizeTitleRequest(string Title, string? ProjectId = null);
public record FindDuplicateRequest(string Title, string? Description = null, string? ProjectId = null);

// Допуск персоны задачи (W3-B7, разрез shared-projects-personas-cut-2026-11.md §3.2):
// одна точка правды «персона → область» — IProjectAccess.ResolvePersona с правом Read (И-1),
// дальше валидация — с ключом арендатора задачи (И-2), а не вызывающего: задача общего
// проекта берёт только персону этого проекта (или её кросс-проектную ProjectTasks-привязку),
// личные (глобальные, сферные) персоны доступны только их владельцу (И-3). Текст отказа или
// null. Ключ чтения персоны и её привязок — её же арендатор: после успешного резолва он верен
// для любого допустного вида (проектной — владелец проекта, прочих — сам вызывающий).
public static class TaskPersonaGate
{
    public static string? Denied(IProjectAccess? access, PersonaManager personas,
        PersonaBindingsService bindings, ISphereDirectory? spheres,
        string callerUserId, string personaId, string? taskProjectId, string tenantId)
    {
        // «Нет» и «чужое» не различаем: текст отказа тот же, что у несуществующей персоны.
        if (access?.ResolvePersona(callerUserId, personaId, ProjectRight.Read) is not { } scope)
            return "Персона не найдена или недоступна";
        var persona = personas.Get(personaId, scope.TenantOwnerId);
        var externalScopes = bindings.BuildExternalTaskScopes(scope.TenantOwnerId, persona);
        return TaskPersonaValidator.Error(personas, tenantId, personaId, taskProjectId, externalScopes, spheres);
    }
}

// Валидация персоны-исполнителя/постановщика задачи: персона существует и принадлежит
// арендатору проекта задачи (ключ — tenantId, а не вызывающий: W3-B7, разрез §3.2 строка B7;
// личной задачи арендатор — сам вызывающий); проектная персона допустима только у задач
// своего проекта, если не имеет кросс-проектной ProjectTasks-привязки с полным доступом
// (externalScopes). null — ошибок нет.
public static class TaskPersonaValidator
{
    public static string? Error(PersonaManager personas, string tenantId, string personaId,
        string? taskProjectId,
        IReadOnlyList<(string ProjectId, bool ReadOnly)>? externalScopes = null,
        ISphereDirectory? spheres = null)
    {
        var persona = personas.Get(personaId, tenantId);
        if (persona is null) return "Персона не найдена или недоступна";
        // Персона сферы — исполнитель в любом проекте своей сферы: синтетические полные скоупы
        // зоны приходят в externalScopes (PersonaBindingsService.BuildExternalTaskScopes)
        // Зона — единая точка правды PersonaZone.VisibleIn (как у исполнителя): внешняя
        // ProjectTasks-привязка не расширяет зону персоны сферы. Без справочника (null) —
        // отказ: fail-closed, зону проверить нечем
        if (PersonaZone.IsSpherePersona(persona))
            return taskProjectId is not null
                && spheres is not null && PersonaZone.VisibleIn(persona, taskProjectId, spheres)
                && externalScopes?.Any(s => s.ProjectId == taskProjectId && !s.ReadOnly) == true
                ? null
                : "Персона сферы может выполнять только задачи проектов своей сферы";
        if (PersonaZone.IsProjectPersona(persona) && persona.ProjectId != taskProjectId)
        {
            // Кросс-проектная ProjectTasks-привязка с полным доступом разрешает
            if (externalScopes is not null)
            {
                var scope = externalScopes.FirstOrDefault(s => s.ProjectId == taskProjectId);
                if (scope != default && !scope.ReadOnly)
                    return null;
            }
            return "Проектная персона может выполнять только задачи своего проекта";
        }
        return null;
    }
}

// Резолв категории статуса по id колонки доски
public static class BoardColumnHelper
{
    // Кастомная колонка проекта → её Category; дефолтная (id == имя категории) →
    // распарсенный статус (todo/inProgress/done); иначе null (не менять статус).
    public static TaskItemStatus? Category(Project? project, string? columnId)
    {
        if (string.IsNullOrEmpty(columnId)) return null;
        var custom = project?.BoardColumns?.FirstOrDefault(c => c.Id == columnId);
        if (custom is not null) return custom.Category;
        return Enum.TryParse<TaskItemStatus>(columnId, ignoreCase: true, out var cat) ? cat : null;
    }

    // Признак «карточка попадает в колонку ревью» (BoardColumn.Role == "review") для
    // DefectRules.EnsureReproOnReview. Только кастомные колонки проекта могут иметь Role —
    // дефолтные (todo/inProgress/done) им не бывают.
    public static bool IsReview(Project? project, string? columnId)
    {
        if (string.IsNullOrEmpty(columnId)) return false;
        var custom = project?.BoardColumns?.FirstOrDefault(c => c.Id == columnId);
        return custom?.Role == "review";
    }
}

// Опции десериализации CreateTaskRequest для ручного парсинга тела в TasksController.Create
// (полю projectId нет в record, но клиент шлёт его в JSON — нужно для резолва колонки).
// Те же настройки, что и в Program.cs для глобального MVC: enum-ы в CamelCase,
// регистр имён свойств не важен.
public static class TaskCreateJson
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNameCaseInsensitive = true,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };
}

// Детская граница «Задач» (Б20d, ADR-041 ред. 8, разрез §14.4): единая точка правил для
// ProjectTasksController (доска) и TasksController (операции по id). Ребёнку: доска своего
// проекта-предмета (все задачи, включая поставленные куратором), создание только себе
// (assignee=me без персоны/исполнителя/фичи/плана/дерева — любое из этих полей 400),
// правка/закрытие/удаление только своих (созданных им, createdByUserId == ребёнок).
// Закрыто самого шага: запуск исполнителя, workflow, колонки доски — у этих ручек [ChildAllowed]
// нет намеренно, их отсекает гейт И1 (сторож ChildModeEndpointGuardTests).
// «Ребёнок ли», «свой ли это проект-предмета» и отказ not_child_subject — в общей точке границы,
// ChildSubjectAccess (Х-W4-47); здесь остаются только правила самих задач.
public static class ChildTaskScope
{
    // Чужая задача ребёнку: не автор (ср. not_task_author у удаления взрослого — там владелец
    // может; ребёнок — нет, поэтому отдельный код).
    public const string ForeignCode = "child_task_foreign";
    public const string FieldsCode = "child_task_fields";

    // «Своя задача» — созданная этим ребёнком (признак ставит сервер в Create:
    // CreatedByActorUserId = вызывающий). Автор неизвестен (null) — не своя: тот же fail-closed,
    // что у TaskAuthorGate.
    public static bool IsOwnTask(TaskItem task, string childId) =>
        task.CreatedByUserId == childId;

    // Запрещённые поля создания (разрез §14.4: «без персоны, исполнителя, фичи и плана»):
    // assignee≠me, персона (исполнителя и постановщика), блок фичи и плана целиком, дерево,
    // привязка к чату исполнителя (исполнитель ребёнку закрыт гейтом И1 — закрыто и поле).
    // Имя первого запрещённого поля или null. Остальные поля (срок, приоритет, колонка, повтор,
    // подзадачи, метки) — обычная задача ребёнку разрешена.
    public static string? CreateDenied(CreateTaskRequest req) =>
        req.Assignee == TaskItemAssignee.Claude ? "assignee"
        : NonEmpty(req.PersonaId) ? "personaId"
        : NonEmpty(req.CreatedByPersonaId) ? "createdByPersonaId"
        : NonEmpty(req.FeatureId) ? "featureId"
        : NonEmpty(req.Role) ? "role"
        : NonEmpty(req.StepRef) ? "stepRef"
        : NonEmpty(req.Lane) ? "lane"
        : NonEmpty(req.StageId) ? "stageId"
        : req.ReviewOf is { Count: > 0 } ? "reviewOf"
        : req.PlanSteps is { Count: > 0 } ? "planSteps"
        : req.Acceptance is { Count: > 0 } ? "acceptance"
        : NonEmpty(req.WorktreePath) ? "worktreePath"
        : NonEmpty(req.WorktreeBranch) ? "worktreeBranch"
        : NonEmpty(req.LinkedSessionId) ? "linkedSessionId"
        : null;

    // Те же запреты при правке — иначе «без исполнителя/фичи» обходился бы одним PUT.
    // В Update empty string = «снять» (для задачи ребёнка это и так пусто) — не отказ;
    // отказывает непустое значение. assigneeUserId — человек-исполнитель: ребёнок не ставит
    // исполнителя даже себе (тот же смысл, что «без исполнителя» при создании).
    // linkedSessionId — та же закрытая запись, что при создании.
    // projectId — исключение из «пусто = снять»: пустая строка здесь не снятие поля, а
    // «сделать личной», а guid — перенос в другой проект; оба уносят задачу с доски предмета
    // (находка 2 ревью R-B20d), поэтому отказывает любое переданное значение (не-null),
    // не только непустое. Не менять поле — не слать поле вовсе (null).
    public static string? UpdateDenied(UpdateTaskRequest req) =>
        req.Assignee == TaskItemAssignee.Claude ? "assignee"
        : NonEmpty(req.AssigneeUserId) ? "assigneeUserId"
        : NonEmpty(req.PersonaId) ? "personaId"
        : NonEmpty(req.FeatureId) ? "featureId"
        : NonEmpty(req.Role) ? "role"
        : NonEmpty(req.StepRef) ? "stepRef"
        : NonEmpty(req.Lane) ? "lane"
        : req.ReviewOf is { Count: > 0 } ? "reviewOf"
        : req.PlanSteps is { Count: > 0 } ? "planSteps"
        : req.Acceptance is { Count: > 0 } ? "acceptance"
        : NonEmpty(req.WorktreePath) ? "worktreePath"
        : NonEmpty(req.WorktreeBranch) ? "worktreeBranch"
        : NonEmpty(req.LinkedSessionId) ? "linkedSessionId"
        : req.ProjectId is not null ? "projectId"
        : null;

    private static bool NonEmpty(string? s) => !string.IsNullOrWhiteSpace(s);

    // Имена кураторов для строки «Эту доску видят: …» — опекуны живого профиля ребёнка в его
    // порядке, без дубликатов; DisplayName, иначе username (дословно та же точка, что у
    // ChildSubjectsController.Viewers, Б14a/решение 64). Снесённый аккаунт без имени в строку
    // не попадает; стора без (прямая сборка без DI) — пустой список, а не выдуманные имена.
    public static List<string> CuratorNames(UserStore? users, string childId) =>
        users?.GetById(childId)?.ChildMode is { } profile
            ? (profile.GuardianUserIds ?? [])
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Distinct(StringComparer.Ordinal)
                .Select(id => users.GetById(id))
                .Where(u => u is not null)
                .Select(u => u!.DisplayName ?? u.Username)
                .ToList()
            : [];

    public static ObjectResult ForeignTask() =>
        new(new { code = ForeignCode, message = "Можно править, закрывать и удалять только свои задачи." })
        { StatusCode = StatusCodes.Status403Forbidden };

    public static JsonResult FieldDenied(string field) =>
        new(new { code = FieldsCode, field, message = $"Задачу себе нельзя ставить с полем {field}." })
        { StatusCode = StatusCodes.Status400BadRequest };
}
