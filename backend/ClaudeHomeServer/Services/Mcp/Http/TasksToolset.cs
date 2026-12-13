using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Filters;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Projector;

namespace ClaudeHomeServer.Services.Mcp.Http;

/// <summary>
/// Задачи владельца (tasks_*) поверх HTTP-транспорта — третий переехавший с node сервер
/// (ADR-012, фаза 2 волна 2). Раньше это был mcp/tasks-server: тонкий JSON-RPC-фасад, который
/// ходил в наш же бэкенд сервисным JWT. Здесь фасад повёрнут напрямую к сервисам (TaskManager,
/// TaskExecutionService, TaskAiService) — HTTP-хоп через собственный Kestrel не нужен.
///
/// Маршрут — <c>POST /mcp/tasks/{sessionId}</c>: хвост несёт СЕССИЮ-ВЫЗЫВАТЕЛЬ, по которой
/// тулсет резолвит проект чата, персону и её кросс-проектные привязки (то, что на stdio ехало
/// env TASKS_PROJECT_ID/TASKS_SELF_PERSONA_ID/TASKS_EXTRA_*). Параметры в ПУТИ, а не в теле:
/// конфиг хода — наш код, тело контролирует модель. Сессия из хвоста обязана принадлежать
/// владельцу токена (GetOwned) — чужая это отказ, а не пустой список.
///
/// ИНВАРИАНТ состава (IMcpToolset): tools/list зависит только от сессии-вызывателя (проект
/// чата, персона, её привязки) — всё это свойства СЕССИИ, от свойств хода состав не зависит.
/// tasks_run_executor подключён всегда; анти-рекурсия (запуск исполнителя с делегированного
/// хода и с реакционного авто-хода постановщика) проверяется на вызов — DelegatedTurnGate,
/// тем же гейтом, что и [DenyOnDelegatedTurn] на TasksController.Execute (MVC-атрибут на
/// McpTransportController не применяется: тулсет зовёт сервисы через DI, минуя конвейер
/// фильтров). Гейт идёт по сессии из ХВОСТА — она уже изолирована по владельцу токена,
/// тогда как заголовок X-Caller-Session-Id клиент мог бы и не прислать.
///
/// Сторож парности со stdio-веткой отката — TasksToolsetParityTests (index.js заморожен).
/// </summary>
[SubsystemUsage("tasks")]
public sealed class TasksToolset(
    TaskManager tasks,
    ProjectManager projects,
    PersonaManager personas,
    TaskExecutionService executor,
    TaskAiService ai,
    PersonaBindingsService bindings,
    SessionManager sessions,
    ISessionBroadcaster broadcaster,
    // Голос фичи (B4): этап и состояние на момент записи штампуются из той же проекции,
    // что в REST PUT features/{id}/note (FeatureNote.StageAtWrite/StateAtWrite).
    FeatureProjector features,
    // Подсистема Notes отключаемая: null — обратная запись в заметку-источник тихо
    // пропускается (см. использование ниже, паритет с TasksController).
    ClaudeHomeServer.Services.Spheres.ISphereDirectory spheres,
    ITurnFrameSource frames,
    // S2b-2b (назначение человека-исполнителя по username): UserStore — та же точка
    // резолва username→id, что у приглашения участника (ProjectMembershipService);
    // IProjectAccess — единственная точка решения о членстве и роли, та же, что у
    // REST-двери TasksController.Update: две двери не должны решать по-разному
    UserStore users,
    IProjectAccess access,
    IActorRightGate actorGate,
    // Старт фичи (B1 разреза «Персоны заводят фичи сами»): единственный серверный вход —
    // контракт, гейты допуска и persisted-операция. Сагу (чат → эпик → инициатор) дописывает B2.
    FeatureStartService featureStarts,
    // M4 (разрез 6fa30f10 §3, tasks_change_route): каталог шаблонов для построения целевого
    // маршрута — тот же WorkflowRouteBuilder, что ручка confirm (Г1: Resolve в одной функции),
    // и уведомление владельцу о поданной заявке (kind claude, диплинк на страницу фичи)
    WorkflowTemplateStore templates,
    NotificationService notifications,
    INoteTaskSync? noteSync = null,
    // B4c: подбор маршрута при агентском создании эпика — тот же фоновый запуск, что у REST-дверей
    WorkflowRecommender? workflowRecommender = null,
    ILogger<TasksToolset>? log = null,
    // Режим ответов (компактный/полный) — живой ключ Mcp:TasksCompactResponses; null — компактный
    IConfiguration? config = null) : IMcpParameterizedToolset
{
    // Имя сервера = первый сегмент маршрута POST /mcp/tasks/{sessionId}. Константа —
    // единственная точка правды для URL конфига хода (ClaudeSession); живёт в Core
    // (см. McpEndpoints.TasksName), здесь — алиас для удобства вызывающих в Main.
    public const string ServerName = McpEndpoints.TasksName;

    // Дефолтные колонки доски: у проекта без кастомных и у личных задач. Category — enum,
    // глобальный camelCase-конвертер отдаёт его как "todo"/"inProgress"/"done" (как stdio)
    private static readonly (string Id, string Name, TaskItemStatus Category)[] DefaultColumns =
    [
        ("todo", "К выполнению", TaskItemStatus.Todo),
        ("inProgress", "В работе", TaskItemStatus.InProgress),
        ("done", "Готово", TaskItemStatus.Done),
    ];

    // Ответы — как у stdio-ветки (JSON.stringify): camelCase, кириллица без \u-экранирования.
    // Чат автора голоса фичи агенту не отдаётся — тем же конвертером, что у REST и SignalR
    // (FeatureNoteJsonConverter): по контракту voice наружу не несёт bySessionId.
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web)
    {
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase), new FeatureNoteJsonConverter() },
    };

    public string Name => ServerName;
    public string Version => "1.0.0";

    // Рубильник читается на каждый вызов: откат на «полный» ответ — правкой appsettings.Local.json
    // без выкатки (источник перечитывается сам)
    private bool CompactMode => config?.GetValue(TasksCompactView.ConfigKey, true) ?? true;

    // Ответ изменяющего вызова: в компактном режиме — без эха присланных текстов и пустых полей
    // (sentKeys — ключи аргументов вызова плюс обязательные к показу), в полном — карточка как раньше
    private JsonObject? MutationCard(TaskItem view, JsonObject arguments, params string[] alsoSent) =>
        CompactMode
            ? TasksCompactView.ForMutation(
                JsonSerializer.SerializeToNode(view, JsonOpts)!.AsObject(),
                arguments.Select(kv => kv.Key).Concat(alsoSent))
            : null;

    // Пояс пользователя для эха срока (задача 30f6a219): по владельцу из токена хода, с
    // фолбэком ResolveTimeZone на UTC, как у планировщика (TaskSchedulerService).
    private TimeZoneInfo UserTimeZone(string? ownerId) =>
        TaskDueCalculator.ResolveTimeZone(users.GetById(ownerId ?? "")?.TimeZone);

    // dueLocal/remindLocal — эхо срока в поясе пользователя (задача 30f6a219). CLI хода может
    // идти по другому поясу (CCS_CHAT_TZ), а срок сервер считает в User.TimeZone; без эха модель
    // видела бы в ответе только dueDate/dueTime — те самые, что сама прислала, — и не замечала
    // сдвига. Строки строятся ПОСЛЕ компакт-фильтра (TaskDueCalculator.DueEchoText) и едут в
    // обоих режимах ответа: компактном и полном (MutationCard → null).
    // Отдельный метод, а не параметры MutationJson: позиционная строка его вызова (как
    // "subtasks" у add_subtask) обязана остаться alsoSent, а не молча стать эхом.
    private McpToolCallResult MutationJsonWithDueEcho(TaskItem view, JsonObject arguments, string ownerId)
    {
        var tz = UserTimeZone(ownerId);
        var dueEcho = TaskDueCalculator.DueEchoText(view, tz, DateTimeOffset.UtcNow);
        var remindEcho = TaskDueCalculator.ReminderEchoText(view, tz, DateTimeOffset.UtcNow);
        var card = MutationCard(view, arguments)
            ?? JsonSerializer.SerializeToNode(view, JsonOpts)!.AsObject();
        if (dueEcho is not null) card["dueLocal"] = dueEcho;
        if (remindEcho is { } echo) card["remindLocal"] = echo;
        return new(card.ToJsonString(JsonOpts));
    }

    private McpToolCallResult MutationJson(TaskItem view, JsonObject arguments, params string[] alsoSent) =>
        MutationCard(view, arguments, alsoSent) is { } card ? new(card.ToJsonString(JsonOpts)) : Json(view);

    public IReadOnlyList<McpToolSchema> ToolsFor(McpToolCallContext context) =>
        TryResolve(context, out var session, out _, out _)
            ? ToolsFor(session.ProjectId is not null)
            : [];

    // Состав фиксированный (инструменты всегда, включая tasks_run_executor — инвариант
    // стабильности состава), различаются только описания контекста: проект чата или личные дела
    private static IReadOnlyList<McpToolSchema> ToolsFor(bool inProject) => inProject ? ProjectChatTools : PersonalTools;

    public async Task<McpToolCallResult> CallAsync(string tool, JsonObject arguments,
        McpToolCallContext context, CancellationToken ct)
    {
        // Хвост не разобрался или указывает на чужую/чужого-владельца сессию — отказ
        // текстом, а не пустой список: право на сессию проверяется на КАЖДЫЙ вызов
        if (!TryResolve(context, out var session, out var persona, out var routeError))
            return Deny(routeError);

        // Живой контекст вместо env stdio-ветки: проект чата, персона-постановщик и её
        // кросс-проектные привязки считаются по САМОЙ сессии на каждый вызов — смена
        // спикера/привязок подхватывается без пересоздания адаптера
        var projectId = session.ProjectId;
        var selfPersonaId = session.PersonaId;
        var extraScopes = bindings.BuildExternalTaskScopes(context.OwnerId, persona);
        // Узкая рамка хода (общий проект, S2a-3a): только задачи проекта чата-вызывателя. Кросс-проектные
        // привязки персоны отбрасываем (зона = один проект), scope=all, список проектов и поиск по
        // всем задачам закрыты. Вердикт только читается; состав tools/list от него не зависит.
        var frame = frames.Frame(context.CallerSessionId, context.OwnerId);
        var narrow = frame == TurnFrameKind.Narrow;
        if (narrow)
        {
            if (NarrowDenied(tool, arguments, projectId)) return Deny(NarrowText);
            extraScopes = [];
        }
        // Право актора хода (S2c-6): tasks_* агента редактора открыты явной строкой таблицы (Q1),
        // остальное — default-deny по актору реестра хода
        if (actorGate.Denied(ActorToolRights.Tasks, tool, context.CallerSessionId, context.OwnerId, projectId)
            is { } actorDenied)
            return Deny(actorDenied);
        var allowed = AllowedProjectIds(projectId, extraScopes);
        var extraReadOnly = extraScopes.Where(s => s.ReadOnly).Select(s => s.ProjectId)
            .ToHashSet(StringComparer.Ordinal);

        switch (tool)
        {
            case "tasks_list_projects":
            {
                // Как stdio-ветка: текущий проект + привязки; недоступные — молча пропуск
                var entries = new List<(string Id, bool ReadOnly, bool Current)>();
                if (projectId is not null) entries.Add((projectId, false, true));
                foreach (var scope in extraScopes.Where(s => s.ProjectId != projectId))
                    entries.Add((scope.ProjectId, scope.ReadOnly, false));
                var result = new List<object>();
                foreach (var e in entries)
                {
                    var proj = projects.GetById(e.Id);
                    if (proj is null || proj.OwnerId != context.OwnerId) continue;
                    result.Add(new { id = e.Id, name = proj.Name, readOnly = e.ReadOnly, current = e.Current });
                }
                return Json(result);
            }

            case "tasks_list":
            {
                var all = tasks.GetByOwner(context.OwnerId).AsEnumerable();
                // Фильтры — повтор REST GetAll (строковое сравнение корректно для ISO-дат)
                all = ApplyFilters(all, arguments);
                all = ApplyDoneWindow(all, arguments);
                // projectId явно указан — точечный запрос по одному (доступному) проекту
                var explicitProject = StringArg(arguments, "projectId");
                if (explicitProject.Length > 0)
                {
                    var denied = ReadDenied(projectId, allowed, explicitProject);
                    if (denied is not null) return Deny(denied);
                    return BriefList(all.Where(t => t.ProjectId == explicitProject));
                }
                if (StringArg(arguments, "scope") == "all")
                    return BriefList(all.Where(t => InScope(projectId, allowed, t, narrow)));
                // scope=context (дефолт): проект чата, либо личные задачи владельца
                var data = projectId is not null
                    ? all.Where(t => t.ProjectId == projectId)
                    : all.Where(t => t.ProjectId is null);
                return BriefList(data);
            }

            case "tasks_search":
            {
                var q = StringArg(arguments, "query");
                var all = tasks.GetByOwner(context.OwnerId).AsEnumerable();
                if (q.Length > 0)
                    all = all.Where(t =>
                        t.Title.Contains(q, StringComparison.OrdinalIgnoreCase)
                        || t.Description.Contains(q, StringComparison.OrdinalIgnoreCase)
                        || t.Labels.Any(l => l.Contains(q, StringComparison.OrdinalIgnoreCase)));
                return Json(all.Where(t => InScope(projectId, allowed, t, narrow)).Select(Brief).ToList());
            }

            case "tasks_get":
            {
                var id = StringArg(arguments, "id");
                var (task, candidates) = GetForRead(context.OwnerId, projectId, allowed, id, narrow);
                // S2c-9: актор-участник — та же проекция TaskView, что в REST (одна точка правды).
                if (task is not null)
                    return TaskJson(ForCaller(task, session, context.OwnerId), context.OwnerId,
                        compact: CompactMode && !(arguments["full"] is JsonValue fv && fv.TryGetValue<bool>(out var wantFull) && wantFull));
                // Неоднозначный префикс: краткий список кандидатов (id + title, до 5), чтобы модель выбрала
                if (candidates is { Count: > 0 })
                    return Deny($"Несколько задач начинаются с «{id}» — уточните id: " +
                        string.Join(", ", candidates.Take(5).Select(t => $"{t.Id} — {t.Title}")) + ".");
                return Deny($"Задача {id} не найдена или недоступна в этом контексте.");
            }

            case "tasks_board_columns":
            {
                if (projectId is null)
                    return Json(new
                    {
                        note = "Личные задачи используют дефолтные колонки.",
                        columns = DefaultColumns.Select(c => new { id = c.Id, name = c.Name, category = c.Category }),
                    });
                var proj = projects.GetById(projectId);
                // Category — enum: глобальный camelCase-конвертер отдаёт "inProgress" как у stdio-ветки
                var cols = proj?.BoardColumns is { Count: > 0 } custom
                    ? custom.Select(c => (Id: c.Id, Name: c.Name, Category: c.Category)).ToList()
                    : [.. DefaultColumns];
                return Json(cols.Select(c => new { id = c.Id, name = c.Name, category = c.Category }));
            }

            case "tasks_create":
            {
                var title = StringArg(arguments, "title");
                if (string.IsNullOrWhiteSpace(title)) return Deny("Название задачи не может быть пустым");
                var modelTier = StringArg(arguments, "modelTier");
                if (modelTier.Length > 0 && !ModelTiers.IsValidWireValue(modelTier))
                    return Deny(ModelTiers.WireError);

                // Приватный чат не привязывается к фиче (S2d-7b-2)
                if (FeatureChatDoor.DenyPrivate(session, FeatureChatDoor.CreateTarget(
                        OptionalArg(arguments, "featureId"), OptionalArg(arguments, "role"))) is { } privateChat)
                    return Deny(privateChat);

                // Чат, ведущий фичу, не заводит задачи чужой фичи (правило FeatureChatBinding; текст
                // отказа общий с REST)
                if (FeatureChatDoor.DenyReason(tasks, FeatureChatDoor.Snapshot(sessions, context.OwnerId),
                        context.OwnerId, session.Id, FeatureChatDoor.CreateTarget(
                            OptionalArg(arguments, "featureId"), OptionalArg(arguments, "role"))) is { } bound)
                    return Deny(bound);

                // Целевой проект: по умолчанию текущий; явный projectId, отличный от
                // текущего, требует полной (не readonly) привязки
                var targetProjectId = OptionalArg(arguments, "projectId") ?? projectId;
                if (targetProjectId is not null && targetProjectId != projectId)
                {
                    var denied = WriteDenied(projectId, allowed, extraReadOnly, targetProjectId);
                    if (denied is not null) return Deny(denied);
                }

                var project = targetProjectId is null
                    ? null
                    : projects.GetById(targetProjectId) is { OwnerId: var owner } p && owner == context.OwnerId ? p : null;
                if (targetProjectId is not null && project is null)
                    return Deny("Проект не найден или недоступен");

                var columnId = StringArg(arguments, "columnId");
                var cat = BoardColumnHelper.Category(project, columnId);
                // Ключ валидатора персоны — арендатор целевого проекта задачи, а не владельца
                // токена (остаток W3-B7, разрез §3.2 строка B7): в проектном чате они совпадают
                // (GetOwned через ResolveOwnerId по проекту), но ключ обязан приходить из проекта
                // задачи, а не из токена. Личная задача (проекта нет) — её арендатор сам вызывающий.
                var tenantId = project?.OwnerId ?? context.OwnerId;
                var personaId = StringArg(arguments, "personaId");
                // Допуск и валидация — тот же TaskPersonaGate, что REST Create (блокер финала a6f43197):
                // ResolvePersona по АКТОРУ идущего хода (И-1: одна точка «персона → область»; И-3:
                // личная — глобальная или сферная — персона принадлежит только своему владельцу,
                // агенту редактора она не открывается), валидация — с ключом арендатора задачи (И-2).
                // Прямой вызов валидатора ключовал только tenantId и глобальную персону владельца
                // участнику принимал: две точки правды на одном правиле. Скоупы привязок гейт
                // берёт у самой назначаемой персоны (её же арендатор), а не у вызывателя — как REST.
                if (personaId.Length > 0
                    && TaskPersonaGate.Denied(access, personas, bindings, spheres,
                        TurnActorId(session.Id, context.OwnerId), personaId, targetProjectId, tenantId)
                        is { } personaError)
                    return Deny(personaError);
                // selfPersonaId — НЕ та же дверь: это собеседник чата, выбранный при его создании
                // (SessionsController), а не выбор актора. Его допуск меряется тем же ключом, что и
                // конфигурация самого чата (арендатор). Перевод на актора отказал бы агенту редактора
                // любой чат общего проекта без руководителя: такой чат ведёт личный ассистент
                // владельца (SessionsController.cs:82-88), и его же персона — автор задач. Принятые
                // тесты прав редактора (SharedProjectTaskWriteRightsTests) на этом краснеют;
                // решение — за постановщиком, эскалировано в отчёте.
                if (selfPersonaId is not null
                    && TaskPersonaValidator.Error(personas, tenantId, selfPersonaId, targetProjectId, extraScopes, spheres) is { } creatorError)
                    return Deny(creatorError);

                // Дефект: гейты DefectRules.EnsureNotClosedAtCreate (статус/категория колонки)
                // и EnsureReproOnReview (Role="review" у колонки ⇒ Repro.Steps обязателен).
                // Колонку передаём целиком, чтобы TaskManager не воссоздавал заглушку —
                // она уже у нас на руках из резолва выше, отдавать минимум данных неуместно
                var targetColumn = project?.BoardColumns?.FirstOrDefault(c => c.Id == columnId);

                // Outcome при создании не передаём — у CreateTaskRequest такого поля нет вовсе
                // (исход дефекта принадлежит только UpdateTaskRequest)
                // planSteps — пред-извлекаем: кривой вход (не-массив/не-объект) → Deny, не NRE (major 4)
                List<PlannedStep>? planSteps;
                try { planSteps = PlanStepsArg(arguments); }
                catch (InvalidOperationException ex) { return Deny(ex.Message); }
                var req = new CreateTaskRequest(
                    Title: title,
                    // Пустая строка едет как есть (паритет со stdio): OptionalArg превратил
                    // бы её в null, но у создания null/"" эквивалентны — форма едина с update
                    Description: arguments.ContainsKey("description") ? StringArg(arguments, "description") : null,
                    ColumnId: columnId.Length > 0 ? columnId : null,
                    Status: cat,
                    Priority: ParseEnum<TaskItemPriority>(arguments, "priority"),
                    DueDate: OptionalArg(arguments, "dueDate"),
                    DueTime: OptionalArg(arguments, "dueTime"),
                    ReminderMinutes: NullableIntArg(arguments, "reminderMinutes"),
                    Assignee: ParseEnum<TaskItemAssignee>(arguments, "assignee"),
                    Recurrence: RecurrenceArg(arguments),
                    PersonaId: personaId.Length > 0 ? personaId : null,
                    Subtasks: SubtasksArg(arguments),
                    Labels: LabelsArg(arguments),
                    ExecutionExpiresAfterMinutes: NullableIntArg(arguments, "executionExpiresAfterMinutes"),
                    ModelTier: modelTier.Length > 0 ? modelTier : null,
                    // Происхождение задачи из окружения чата: персона-постановщик и чат-источник
                    CreatedByPersonaId: selfPersonaId,
                    SourceSessionId: session.Id,
                    WorktreePath: OptionalArg(arguments, "worktreePath"),
                    WorktreeBranch: OptionalArg(arguments, "worktreeBranch"),
                    // Вид карточки и шаги воспроизведения дефекта. null Kind — Task (дефолт)
                    Kind: KindArg(arguments),
                    Repro: ReproArg(arguments),
                    // Разметка фичи (режим «Исполнение фичи»): featureId/stepRef/lane — свободные
                    // строки, role — enum из TaskRoles, reviewOf — список id. null = «не задано»;
                    // валидация (role/verdict из списка, эпик существует) — fail-closed в TaskManager
                    FeatureId: OptionalArg(arguments, "featureId"),
                    Role: OptionalArg(arguments, "role"),
                    StepRef: OptionalArg(arguments, "stepRef"),
                    Lane: OptionalArg(arguments, "lane"),
                    StageId: OptionalArg(arguments, "stageId"),
                    ReviewOf: LabelsArg(arguments, "reviewOf"),
                    PlanSteps: planSteps,
                    // Создатель — актор хода-создателя (редактор общего проекта и т.п.); актор
                    // неизвестен — ход шёл с правами арендатора, значит им и создана (F-9)
                    CreatedByActorUserId: sessions.GetTurnActor(session.Id, context.OwnerId) ?? context.OwnerId,
                    ReportToSessionId: InheritedReportTarget(session.Id, context.OwnerId),
                    Acceptance: AcceptanceArg(arguments));
                // Фичевые поля при создании — тот же предикат, что на дверях правки (F2-M2,
                // возврат финала db216f32): FeatureOwnerGate, по актору идущего хода — агент
                // редактора не может больше человека-редактора. Отказ до первой мутации.
                if (FeatureOwnerGate.DeniedForCreate(access, TurnActorId(session.Id, context.OwnerId),
                        context.OwnerId, targetProjectId, req) is { } featureDenied)
                    return Deny($"{featureDenied} ({FeatureOwnerGate.ErrorCode})");
                // Сверка ссылок planSteps[].acceptance с эпиком (разрез §1, шаг 2B):
                // невалидная ссылка — отказ 400 до первой записи (см. PlanStepLinksDenied)
                if (PlanStepLinksDenied(tasks, req.FeatureId, planSteps, context.OwnerId) is { } linksDenied)
                    return Deny(linksDenied);
                TaskItem created;
                try
                {
                    created = tasks.Create(targetProjectId, context.OwnerId, req, targetColumn);
                }
                catch (InvalidOperationException ex)
                {
                    // 400-семантика: гейт DefectRules (EnsureNotClosedAtCreate/EnsureReproOnReview)
                    // — тот же текст, что в REST-контроллере, в Deny пробрасываем как есть
                    return Deny(ex.Message);
                }
                await broadcaster.ToTaskBoard(context.OwnerId, created.ProjectId, new TaskChangedMessage("created", created));
                // B4c: агентски созданный эпик получает предложение маршрута так же, как созданный
                // через REST; ключ владельца — арендатор записи (внутри Start), сбой не роняет ответ
                EpicWorkflowRecommend.Start(workflowRecommender, tasks, broadcaster, sessions, projects, log, created);
                // Эхо срока (задача 30f6a219): пояс пользователя — по владельцу из токена хода, у
                // ребёнка/container-пользователя он свой. Формирует TaskDueCalculator (общий с stdio).
                return MutationJsonWithDueEcho(ForCaller(created, session, context.OwnerId), arguments, context.OwnerId);
            }

            case "tasks_update":
            {
                var id = StringArg(arguments, "id");
                if (tasks.GetById(id) is not { OwnerId: var taskOwner } existing || taskOwner != context.OwnerId)
                    return Deny($"Задача {id} не найдена.");
                var denied = TaskDenied(projectId, allowed, existing, narrow);
                if (denied is not null) return Deny(denied);

                // Смена фичи задачи (featureId или превращение в эпик ролью) — та же дверь, что у создания
                if (FeatureChatDoor.DenyPrivate(session, FeatureChatDoor.UpdateTarget(existing,
                        arguments.ContainsKey("featureId") ? StringArg(arguments, "featureId") : null,
                        arguments.ContainsKey("role") ? StringArg(arguments, "role") : null)) is { } privateChat)
                    return Deny(privateChat);
                if (FeatureChatDoor.DenyReason(tasks, FeatureChatDoor.Snapshot(sessions, context.OwnerId),
                        context.OwnerId, session.Id, FeatureChatDoor.UpdateTarget(existing,
                            arguments.ContainsKey("featureId") ? StringArg(arguments, "featureId") : null,
                            arguments.ContainsKey("role") ? StringArg(arguments, "role") : null)) is { } bound)
                    return Deny(bound);

                // B4: голос фичи (волна 6, разрез п.2). Право — только по единому правилу членства
                // FeatureChatMembership: пишет curator или orchestrator фичи, executor — нет (риск 6
                // разреза: своей копии правила не заводим). Отказ fail-closed: чат без членства в
                // фиче тоже не пишет. Не-эпик — тот же 400-текст, что у REST PUT note.
                // R-B4 минор 1 (ADR-031 §4): право — белый список видов связи {curator, orchestrator},
                // а не «не executor»: новый вид, который Б2 добавит в BuildDetailed («key», цепочка
                // ключевого чата), не должен молча получить право — только явный вход в список.
                var featureNoteArg = arguments.ContainsKey("featureNote") ? StringArg(arguments, "featureNote") : null;
                FeatureEstimate? featureEstimateArg = null;
                if (arguments.ContainsKey("featureEstimate") && arguments["featureEstimate"] is not null)
                {
                    if (string.IsNullOrWhiteSpace(featureNoteArg))
                        return Deny("Оценка пишется вместе с голосом (featureNote)");
                    if (arguments["featureEstimate"] is not JsonObject) return Deny("featureEstimate: ожидается объект");
                    featureEstimateArg = FeatureEstimateArg(arguments);
                }
                // Право голоса фичи: членство — боевая BuildDetailed; TestVoiceLinkOverride — тестовый
                // шов (в проде null): через него тест подменяет ОДНУ связь (session, feature) вне
                // белого списка, и решение гейта зависит от предиката CanWriteFeatureVoice, а не
                // от «не executor». Общий предикат для featureNote и awaitingHuman на эпике.
                bool CanWriteVoiceHere()
                {
                    FeatureChatMembership.Link? voiceLink = null;
                    if (TestVoiceLinkOverride is { } testLink)
                    {
                        voiceLink = testLink(session.Id, existing.Id);
                    }
                    else
                    {
                        var membership = FeatureChatMembership.BuildDetailed(
                            tasks.GetByOwner(context.OwnerId).ToList(), FeatureChatDoor.Snapshot(sessions, context.OwnerId));
                        if (membership.TryGetValue(session.Id, out var memberFeatures)
                            && memberFeatures.TryGetValue(existing.Id, out var prodLink)) voiceLink = prodLink;
                    }
                    return voiceLink is not null && CanWriteFeatureVoice(voiceLink);
                }
                if (featureNoteArg is not null)
                {
                    if ((arguments.ContainsKey("role") ? StringArg(arguments, "role") : existing.Role) != TaskRoles.Feature)
                        return Deny("Голос пишется только у фичи (role=feature)");
                    if (!CanWriteVoiceHere())
                        return Deny("Голос фичи пишет оркестратор или человек");
                    // Права проверены — теперь ограничения таблицы оценки
                    if (featureEstimateArg?.Validate() is { } invalidEstimate) return Deny(invalidEstimate);
                }

                // FS-E1: ожидание человека. {ask} ставит, null снимает; Since штампует сервер. Гейты те
                // же, что у остального tasks_update (выше), на эпике — ещё право голоса. Отказ — до
                // первой мутации.
                var awaitingPresent = arguments.ContainsKey("awaitingHuman");
                string? awaitingAsk = null;
                if (awaitingPresent && arguments["awaitingHuman"] is { } awaitingNode)
                {
                    if (awaitingNode is not JsonObject awaitingObj)
                        return Deny("awaitingHuman: ожидается объект {ask} или null");
                    awaitingAsk = awaitingObj["ask"] is JsonValue askValue && askValue.TryGetValue<string>(out var askText)
                        ? askText : null;
                    if (TaskManager.AwaitingAskError(awaitingAsk) is { } askError) return Deny(askError);
                }
                if (awaitingPresent && existing.Role == TaskRoles.Feature && !CanWriteVoiceHere())
                    return Deny("Ожидание на эпике фичи ставит оркестратор или человек");

                // Целевой проект для валидации колонки/персоны: текущий, либо новый из projectId
                string? targetProjectId = existing.ProjectId;
                var newProjectId = arguments.ContainsKey("projectId") ? StringArg(arguments, "projectId") : null;
                if (newProjectId is not null)
                {
                    targetProjectId = newProjectId.Length == 0 ? null : newProjectId;
                    if (targetProjectId is not null
                        && projects.GetById(targetProjectId)?.OwnerId != context.OwnerId)
                        return Deny("Проект не найден или недоступен");
                    if (targetProjectId is not null && targetProjectId != projectId)
                    {
                        var writeDenied = WriteDenied(projectId, allowed, extraReadOnly, targetProjectId);
                        if (writeDenied is not null) return Deny(writeDenied);
                    }
                }
                var modelTier = StringArg(arguments, "modelTier");
                if (modelTier.Length > 0 && !ModelTiers.IsValidWireValue(modelTier))
                    return Deny(ModelTiers.WireError);

                var columnId = arguments.ContainsKey("columnId") ? StringArg(arguments, "columnId") : null;
                var targetProject = targetProjectId is null ? null : projects.GetById(targetProjectId);
                var cat = columnId is null ? null : BoardColumnHelper.Category(targetProject, columnId);
                // Дефект: колонка ревью ⇒ нужен Repro.Steps (EnsureReproOnReview). Колонка для
                // гейта — та, в которой карточка ОКАЖЕТСЯ после Update: новая из req.columnId
                // либо текущая (когда columnId не менялся — а review-колонка могла уже стоять).
                // Без текущей колонки гейт не срабатывает на repro:{} для дефекта, уже стоящего
                // в ревью (находка 2 ревью Глеба).
                BoardColumn? effectiveColumn = null;
                if (!string.IsNullOrEmpty(columnId))
                    effectiveColumn = targetProject?.BoardColumns?.FirstOrDefault(c => c.Id == columnId);
                else if (existing.ColumnId is not null && targetProject?.BoardColumns is { } currentColumns)
                    effectiveColumn = currentColumns.FirstOrDefault(c => c.Id == existing.ColumnId);
                var personaId = StringArg(arguments, "personaId");
                // Ключ валидатора — арендатор проекта задачи (остаток W3-B7, разрез §3.2 строка B7),
                // тот же вывод, что у «me» ниже: существующая задача общего проекта лежит под
                // арендатором, и её проектная персона принадлежит ему. Осиротевший проект задачи —
                // ключ по токену, как прежде (задача под ним же, сверка OwnerId выше).
                var tenantId = targetProject?.OwnerId ?? context.OwnerId;
                // Тот же TaskPersonaGate, что в создании и в REST Update: допуск — ResolvePersona по
                // актору идущего хода (И-1, И-3), валидация — с ключом арендатора задачи (И-2) и
                // скоупами самой назначаемой персоны (блокер 2.1). Без резолва агент редактора брал
                // глобальную персону владельца — чего REST уже не делал.
                if (personaId.Length > 0
                    && TaskPersonaGate.Denied(access, personas, bindings, spheres,
                        TurnActorId(session.Id, context.OwnerId), personaId, targetProjectId, tenantId)
                        is { } personaError)
                    return Deny(personaError);

                // Человек-исполнитель (S2b-2b): «me»/«claude» — прежний путь (enum), но они
                // сняют прежнего исполнителя-участника, а не оставят его в записи (M1 ревью
                // e9f308b0): без AssigneeUserId блок TaskManager «if (req.AssigneeUserId is
                // not null)» не срабатывает, участник остаётся, а ResolveMeUserId после
                // «участник → me» вернул бы участника, а не владельца.
                // Любое другое непустое значение assignee — username участника проекта задачи:
                // резолв только среди участников (владелец + члены — та же точка доступа, что
                // у REST-двери), иначе отказ тем же типом и тем же словарём кодов TaskManager
                // (своих строк кодов здесь не заводим). Персонную задачу отклоняет сам
                // TaskManager (person_task_not_assignable) — здесь её не предугадываем.
                // Отказ — до первой мутации: при отказе запись не меняется.
                var assigneeEnum = ParseEnum<TaskItemAssignee>(arguments, "assignee");
                string? assigneeUserId = null;
                if (assigneeEnum is null && arguments.ContainsKey("assignee"))
                {
                    var assigneeName = StringArg(arguments, "assignee").Trim();
                    if (assigneeName.Length > 0)
                    {
                        var (assigneeId, assigneeDenied) = ResolveAssigneeUsername(
                            targetProjectId, context.OwnerId, assigneeName);
                        if (assigneeDenied is not null) return Deny(AssigneeDeniedText(assigneeDenied));
                        assigneeUserId = assigneeId;
                    }
                }
                else if (assigneeEnum == TaskItemAssignee.Me)
                {
                    // «me» = исполнитель — владелец: id владельца проекта задачи TaskManager
                    // трактует как снятие (AssigneeUserId=null, Assignee=Me) — тот же смысл,
                    // что у REST-двери (TasksController: «id владельца — не отказ, поле
                    // сбрасывается»). Без смены проекта targetProject — проект задачи, поэтому
                    // id совпадает с тем, чем TaskManager меряет «на владельца» (tenantOwnerId).
                    assigneeUserId = targetProject?.OwnerId ?? context.OwnerId;
                }
                else if (assigneeEnum == TaskItemAssignee.Claude)
                {
                    // «claude» — человека-исполнителя нет: "" снимает поле (та же семантика
                    // строковых полей UpdateTaskRequest, что у personaId/labels выше).
                    assigneeUserId = "";
                }

                // Дефект: вердикт. VerifiedAt/PersonaId подставляет сервер из сессии вызова —
                // хвост-сессия уже изолирована по владельцу, её PersonaId даёт автора вердикта.
                // null-сессия/персона (чат без персоны) → проверка человеком (PersonaId == null).
                var verificationArg = VerificationArg(arguments);
                var verificationEffective = verificationArg is null ? null : new TaskVerification
                {
                    Notes = verificationArg.Notes,
                    Verdict = verificationArg.Verdict,
                    ReturnReason = verificationArg.ReturnReason,
                    VerifiedAt = DateTime.UtcNow,
                    PersonaId = session.PersonaId,
                };
                // Outcome — поле только Defect (паспорт 432b6de2, проверка Д-3): обычная задача
                // не получает Outcome ни при каком раскладе. Для kind=task (и «не передано» при
                // существующей Task) отбрасываем значение на входе.
                var kindEffective = KindArg(arguments) ?? existing.Kind;
                var outcomeArg = kindEffective == TaskKind.Defect ? OutcomeArg(arguments) : null;

                var wasDone = existing.Status == TaskItemStatus.Done;
                // B3: роль ДО правки — снимок: TaskManager правит тот же объект стора, после
                // Update читать existing.Role — уже новую роль.
                var roleBefore = existing.Role;
                // planSteps — пред-извлекаем: кривой вход (не-массив/не-объект) → Deny, не NRE (major 4)
                List<PlannedStep>? planSteps;
                try { planSteps = arguments.ContainsKey("planSteps") ? PlanStepsArg(arguments) : null; }
                catch (InvalidOperationException ex) { return Deny(ex.Message); }
                var req = new UpdateTaskRequest(
                    Title: OptionalArg(arguments, "title"),
                    // Пустая строка = ОЧИСТИТЬ (семантика UpdateTaskRequest), null = не менять;
                    // OptionalArg глотал очистку молча (блокер приёмки волны 2.1)
                    Description: arguments.ContainsKey("description") ? StringArg(arguments, "description") : null,
                    Status: cat ?? ParseEnum<TaskItemStatus>(arguments, "status"),
                    Priority: ParseEnum<TaskItemPriority>(arguments, "priority"),
                    DueDate: arguments.ContainsKey("dueDate") ? StringArg(arguments, "dueDate") : null,
                    DueTime: arguments.ContainsKey("dueTime") ? StringArg(arguments, "dueTime") : null,
                    ReminderMinutes: NullableIntArg(arguments, "reminderMinutes"),
                    Assignee: assigneeEnum,
                    // id участника из резолва username, id владельца для «me», "" для «claude»
                    // (null = не менять, как у других полей): применение — в TaskManager, там
                    // же «на владельца» и "" равны «снять» — прежний участник не остаётся в записи
                    AssigneeUserId: assigneeUserId,
                    Recurrence: arguments.ContainsKey("recurrence") ? RecurrenceArg(arguments) : null,
                    PersonaId: arguments.ContainsKey("personaId") ? personaId : null,
                    ResultMarkdown: arguments.ContainsKey("resultMarkdown") ? StringArg(arguments, "resultMarkdown") : null,
                    LinkedFiles: arguments.ContainsKey("linkedFiles") ? LabelsArg(arguments, "linkedFiles") : null,
                    Subtasks: null, // подзадачи — отдельными инструментами (add/toggle), как у stdio
                    Labels: arguments.ContainsKey("labels") ? LabelsArg(arguments) : null,
                    ColumnId: columnId,
                    ProjectId: newProjectId,
                    ExecutionExpiresAfterMinutes: NullableIntArg(arguments, "executionExpiresAfterMinutes"),
                    ModelTier: arguments.ContainsKey("modelTier") ? modelTier : null,
                    WorktreePath: arguments.ContainsKey("worktreePath") ? StringArg(arguments, "worktreePath") : null,
                    WorktreeBranch: arguments.ContainsKey("worktreeBranch") ? StringArg(arguments, "worktreeBranch") : null,
                    // Вид карточки, шаги воспроизведения, вердикт проверки и исход дефекта.
                    // null/не передано = «не менять», как и для остальных полей update
                    Kind: KindArg(arguments),
                    Repro: arguments.ContainsKey("repro") ? ReproArg(arguments) : null,
                    Verification: verificationEffective,
                    Outcome: outcomeArg,
                    // Разметка фичи: null = не менять, "" = очистить (строки), список = целиком
                    // (reviewOf). Та же семантика, что у dueDate/worktreePath/labels выше
                    FeatureId: arguments.ContainsKey("featureId") ? StringArg(arguments, "featureId") : null,
                    Role: arguments.ContainsKey("role") ? StringArg(arguments, "role") : null,
                    StepRef: arguments.ContainsKey("stepRef") ? StringArg(arguments, "stepRef") : null,
                    Lane: arguments.ContainsKey("lane") ? StringArg(arguments, "lane") : null,
                    ReviewOf: arguments.ContainsKey("reviewOf") ? LabelsArg(arguments, "reviewOf") : null,
                    // Критерии приёмки и свидетельства: null = не менять. Гейт закрытия и запрет
                    // исполнителю менять критерии — в TaskManager.Update (здесь только разбор)
                    Acceptance: AcceptanceArg(arguments),
                    Evidence: EvidenceArg(arguments),
                    PlanSteps: planSteps);
                // Фичевые поля и жизнь фичи — только владельцу проекта (возврат ревью R-F2-T1):
                // тот же предикат, что на REST PUT (FeatureOwnerGate), по актору идущего хода —
                // агент редактора не может больше человека-редактора. Отказ до первой мутации.
                if (FeatureOwnerGate.Denied(access, TurnActorId(session.Id, context.OwnerId), existing, req)
                    is { } featureDenied)
                    return Deny($"{featureDenied} ({FeatureOwnerGate.ErrorCode})");
                // Сверка ссылок planSteps[].acceptance с эпиком (разрез §1, шаг 2B). Эффективная
                // фича: req её меняет, иначе действует существующая; "" — снятие (семантика как
                // у TaskManager: пустая строка = очистить featureId)
                var linksFeatureId = req.FeatureId is null ? existing.FeatureId
                    : req.FeatureId.Trim().Length == 0 ? null : req.FeatureId.Trim();
                if (PlanStepLinksDenied(tasks, linksFeatureId, planSteps, context.OwnerId) is { } linksDenied)
                    return Deny(linksDenied);
                TaskItem updated;
                try
                {
                    // Агентский путь (MCP): isAgentCall=true — гард против затирания
                    // DroppedByHumanAt выдаёт внятный 400 вместо молчаливого 200 OK
                    // (фикс-волна 4 team-blocker-honest)
                    // Исполнитель здесь = сессия привязана к задаче (session.TaskId == id). MCP всегда
                    // идёт под сервисным токеном и claim typ=svc не сверяет; REST (TasksController.Update)
                    // сверяет callerSession.TaskId только под сервисным токеном. Закрытие эпика обе двери
                    // запрещают по общему признаку: исполнитель задачи или делегированный ход.
                    // Один предикат для обоих гардов эпика (закрытие и возобновление, дефект df85c799):
                    // отказ бросает TaskManager, здесь он превращается в content-ошибку.
                    bool denyFeature = DenyFeatureClose(session, context.OwnerId);
                    updated = tasks.Update(id, req, effectiveColumn, isAgentCall: true,
                        callerIsExecutor: session.TaskId == id,
                        denyFeatureClose: denyFeature, denyFeatureReopen: denyFeature,
                        // Арендатор проекта задачи — из проекта (тот же источник, что у REST PUT):
                        // «назначение на владельца» и ключ записи меряются им, а не OwnerId записи
                        tenantOwnerId: targetProject?.OwnerId)
                        ?? throw new InvalidOperationException($"Задача {id} не найдена");
                }
                catch (TaskManager.TaskAssigneeDeniedException ex)
                {
                    // Отказ TaskManager назначить человека (персонная задача): тип и словарь
                    // кодов — его; к тексту добавляю код ветки, чтобы вызывающий различал отказы
                    return Deny(AssigneeDeniedText(ex));
                }
                catch (InvalidOperationException ex)
                {
                    // 400-семантика: гейт DefectRules + защита от затирания снятой задачи —
                    // тот же текст, что в REST-контроллере; catch же ловит и наш «не найдена»
                    // с подставленным id (см. ?? throw выше)
                    return Deny(ex.Message);
                }
                // Голос пишется после основного Update: один вызов = один итоговый экземпляр,
                // broadcast уходит уже с голосом. At/StageAtWrite/StateAtWrite штампует сервер из
                // проекции (агент их не передаёт), как в REST PUT note: стадия — активная стадия
                // конвейера (FeatureBrief.ActiveStageOf, та же база, что у StaleOf — B14 возврат
                // FIN), категория — FeatureBrief.KindAtWriteOf (та же величина, что brief.kind —
                // B15, дефект 415c1c80); пустой текст снимает голос внутри SetFeatureNote.
                // FS-O2b: снимок учёта для строки estimate_set (stage/planState/accepted/total) —
                // из той же проекции, что стадия и категория: run строится ОДИН раз, второй Build
                // нет. run == null (проекции нет) — контекста нет, в журнал идут null.
                if (featureNoteArg is not null)
                {
                    var run = features.Project(existing.Id, context.OwnerId);
                    var stageAtWrite = run is null ? "" : FeatureBrief.ActiveStageOf(run);
                    var estimateContext = run is null ? null
                        : new TaskManager.FeatureEstimateContext(stageAtWrite,
                            run.StepProgress.PlanState, run.StepProgress.Accepted, run.StepProgress.Total);
                    try
                    {
                        updated = tasks.SetFeatureNote(existing.Id, featureNoteArg, session.Id, byUser: false,
                            stageAtWrite,
                            run is null ? "" : FeatureBrief.KindAtWriteOf(run), featureEstimateArg,
                            estimateContext) ?? updated;
                    }
                    catch (TaskManager.FeatureEstimateShiftException ex)
                    {
                        // FS-O1: сдвиг оценки сверх порога без why. Гейт — в TaskManager под тем же
                        // замком, что и запись (сравнение с актуальной оценкой, а не со снимком
                        // тулсета); здесь отказ становится 400-текстом, без исключения наружу.
                        // Основной Update этого же вызова уже применён (он идёт выше) — о нём
                        // досвидательим, голос и оценка при этом не записаны.
                        await broadcaster.ToTaskBoard(context.OwnerId, updated.ProjectId,
                            new TaskChangedMessage("updated", updated));
                        return Deny(ex.Message);
                    }
                }
                // FS-E1: ожидание человека — после Update (тот же приём, что голос выше): в закрытую
                // этим же вызовом задачу ожидание не ставим (Update уже снял его при переходе в Done)
                if (awaitingPresent)
                {
                    if (awaitingAsk is not null)
                    {
                        if (updated.Status != TaskItemStatus.Done)
                            updated = tasks.SetAwaitingHuman(existing.Id, awaitingAsk) ?? updated;
                    }
                    else
                        updated = tasks.ClearAwaitingHuman(existing.Id) ?? updated;
                }
                await broadcaster.ToTaskBoard(context.OwnerId, updated.ProjectId, new TaskChangedMessage("updated", updated));

                // B3 (разрез 6c51a42a): tasks_update, превративший задачу в фичу, получает тот же
                // подбор и авто-выбор, что tasks_create, — только при включённой оси. Обычная
                // правка фичи ничего не подбирает: свой подбор уже был при создании.
                EpicWorkflowRecommend.StartOnFeatureConversion(workflowRecommender, tasks, broadcaster, sessions, projects, log,
                    roleBefore, updated);

                // Завершение регулярной задачи → следующий экземпляр серии (тот же путь, что REST)
                if (!wasDone && updated.Status == TaskItemStatus.Done && updated.Recurrence is not null)
                {
                    var next = tasks.SpawnNextOccurrence(updated);
                    if (next is not null)
                        await broadcaster.ToTaskBoard(context.OwnerId, next.ProjectId, new TaskChangedMessage("created", next));
                }
                // Обратная запись в заметку-источник: смена done-состояния ставит/снимает галочку
                if (wasDone != (updated.Status == TaskItemStatus.Done))
                    await (noteSync?.SyncTaskToNoteAsync(context.OwnerId, updated) ?? Task.CompletedTask);
                // Волна 1 team-blocker-honest: если у задачи открыт блокер — гасим по факту,
                // координатор сам снял причину правкой постановки.
                // S2 (фикс-волна): сигнал засчитывается только если вызывающая сессия — сам
                // штаб (caller == task.SourceSessionId). Иначе вызов из чата исполнителя
                // погасил бы карточку текстом «штаб переписал задачу» — действие приписано,
                // которого не было.
                FireResolveBlockerByTask(updated, session.Id,
                    "штаб переписал задачу — блокер снят");
                // Эхо срока (задача 30f6a219): как в create — модель видит фактический момент
                // срока в поясе пользователя и остаток времени, расхождение с намерением видно сразу.
                return MutationJsonWithDueEcho(ForCaller(updated, session, context.OwnerId), arguments, context.OwnerId);
            }

            case "tasks_complete":
            {
                var id = StringArg(arguments, "id");
                if (GetAccessible(context.OwnerId, projectId, allowed, id, narrow) is not { } task)
                    return Deny($"Задача {id} не найдена или недоступна в этом контексте.");
                // Дефект: вердикт/исход. Автор вердикта берётся из сессии вызова (заголовок
                // X-Caller-Session-Id на REST-пути, хвост-сессия здесь); null PersonaId у чата
                // без персоны → человек проверяет лично.
                var verificationArg = VerificationArg(arguments);
                var verificationEffective = verificationArg is null ? null : new TaskVerification
                {
                    Notes = verificationArg.Notes,
                    Verdict = verificationArg.Verdict,
                    ReturnReason = verificationArg.ReturnReason,
                    VerifiedAt = DateTime.UtcNow,
                    PersonaId = session.PersonaId,
                };
                // Outcome — поле только Defect (паспорт 432b6de2, проверка Д-3); обычная задача
                // не получает Outcome ни при каком раскладе.
                // Исключение — эпик фичи (role=feature): закрытие без проверки по явной пометке.
                var outcomeArg = task.Kind == TaskKind.Defect || task.Role == TaskRoles.Feature
                    ? OutcomeArg(arguments) : null;
                var wasDone = task.Status == TaskItemStatus.Done;
                var completeReq = new UpdateTaskRequest(
                    Status: TaskItemStatus.Done,
                    ResultMarkdown: arguments.ContainsKey("resultMarkdown") ? StringArg(arguments, "resultMarkdown") : null,
                    LinkedFiles: arguments.ContainsKey("linkedFiles") ? LabelsArg(arguments, "linkedFiles") : null,
                    Verification: verificationEffective,
                    Outcome: outcomeArg,
                    // Свидетельства по критериям приёмки; отказ гейта — Deny с перечнем незакрытых
                    Evidence: EvidenceArg(arguments));
                // Фичевые поля и жизнь фичи — только владельцу проекта (возврат ревью R-F2-T1):
                // тот же предикат, что у tasks_update и REST PUT, по актору идущего хода:
                // закрыть эпик фичи агентом редактора — тот же отказ, что человеку-редактору.
                // Отказ до первой мутации, задача цела.
                if (FeatureOwnerGate.Denied(access, TurnActorId(session.Id, context.OwnerId), task, completeReq)
                    is { } featureDenied)
                    return Deny($"{featureDenied} ({FeatureOwnerGate.ErrorCode})");
                TaskItem updated;
                try
                {
                    updated = tasks.Update(id, completeReq,
                        // Агентский путь (MCP): защита от затирания снятой задачи —
                        // tasks_complete на снятой задаче вернёт 400 вместо молчаливого 200 OK
                        isAgentCall: true,
                        callerIsExecutor: session.TaskId == id,
                        denyFeatureClose: DenyFeatureClose(session, context.OwnerId),
                        // P2-2: сессия вызова — для переадресации tasks_complete interview-задачи
                        // в RecordInterviewBrief (бриф пишет только ключевой чат фичи)
                        callerSessionId: session.Id)
                        ?? throw new InvalidOperationException($"Задача {id} не найдена");
                }
                catch (InvalidOperationException ex)
                {
                    // 400-семантика: EnsureVerificationOnClose — дефект без вердикта и без
                    // ClosedWithoutCheck. Передаём тот же текст, что REST-контроллер; catch
                    // же ловит и наш «не найдена» с подставленным id (см. ?? throw выше)
                    return Deny(ex.Message);
                }
                await broadcaster.ToTaskBoard(context.OwnerId, updated.ProjectId, new TaskChangedMessage("updated", updated));
                if (!wasDone && updated.Recurrence is not null
                    && tasks.SpawnNextOccurrence(updated) is { } next)
                    await broadcaster.ToTaskBoard(context.OwnerId, next.ProjectId, new TaskChangedMessage("created", next));
                if (wasDone != (updated.Status == TaskItemStatus.Done))
                    await (noteSync?.SyncTaskToNoteAsync(context.OwnerId, updated) ?? Task.CompletedTask);
                // Волна 1 team-blocker-honest: задача-блокер закрыта координатором — гасим
                // блокер по факту, стадия возвращается в работу.
                // S2 (фикс-волна): caller == SourceSessionId — иначе правка из чата исполнителя
                // гасит карточку «штаб закрыл задачу», приписанного действия нет
                FireResolveBlockerByTask(updated, session.Id,
                    "штаб закрыл задачу — блокер снят");
                return CompleteResponse(ForCaller(updated, session, context.OwnerId), arguments);
            }

            case "tasks_run_executor":
            {
                // Анти-рекурсия — тот же гейт, что [DenyOnDelegatedTurn] на TasksController.
                // Execute: fail-closed без вызывателя, запрет на делегированном ходу. Ход-реакция
                // на доклад исполнителя запускать может — запрет снят решением владельца.
                // Сессия — из хвоста (уже изолирована по владельцу), заголовку от клиента
                // доверять нельзя. failOpenWhenUnknown: false формально недостижим (сессию
                // резолвит TryResolve выше, пустого id сюда не доезжает) — fail-closed
                // защита на будущее. Квота team-implement снята вместе с бюджетом итерации
                // (фича «Снять бюджетные лимиты», 12.12.2026) — остался ЧИСТЫЙ гейт
                // состояний (gateTeamRun), возвратов квот при отказах больше нет.
                var gate = DelegatedTurnGate.Decide(
                    sessions, context.OwnerId, session.Id,
                    "Запуск задачи на исполнение",
                    alsoWhenExecutorSuppressed: false,
                    failOpenWhenUnknown: false,
                    allowedDepth: McpEndpoints.RunExecutorAllowedDepth,
                    gateTeamRun: true);
                if (!gate.Allowed) return Deny(gate.DenyText!);

                var taskId = StringArg(arguments, "taskId");
                if (tasks.GetById(taskId) is not { OwnerId: var owner } task || owner != context.OwnerId)
                    return Deny($"Задача {taskId} не найдена.");
                // Скоуп задачи: исполнитель стартует в рабочем каталоге её проекта — задача
                // чужого (непривязанного) проекта запускаться не должна, как её не пустил бы
                // tasks_update (усилитель блокера 2.1: у stdio этой проверки не было вовсе)
                var scopeDenied = TaskDenied(projectId, allowed, task, narrow);
                if (scopeDenied is not null) return Deny(scopeDenied);
                if (FeatureChatDoor.DenyPrivate(session, FeatureChatDoor.TargetFeature(task)) is { } privateChat)
                    return Deny(privateChat);
                // Чат, ведущий фичу, не запускает исполнителя задачи чужой фичи
                if (FeatureChatDoor.DenyReason(tasks, FeatureChatDoor.Snapshot(sessions, context.OwnerId),
                        context.OwnerId, session.Id, FeatureChatDoor.TargetFeature(task)) is { } chatBound)
                    return Deny(chatBound);
                try
                {
                    // Доклад о завершении пойдёт в чат ЗАПУСТИВШЕГО (он ждёт результат), а не только
                    // в чат-создатель карточки; запись делает сам запуск после захвата claim'а —
                    // отказ («уже работает сессия») адресата не меняет
                    var executed = await executor.ExecuteAsync(task, auto: false,
                        new ExecutorLauncher(session.Id, session.PersonaId),
                        sessions.GetTurnActor(session.Id, context.OwnerId));
                    // Волна 1 team-blocker-honest: координатор перезапустил исполнителя по
                    // задаче-блокеру — гасим блокер по факту, стадия возвращается в работу.
                    // S2 (фикс-волна): caller == SourceSessionId — иначе запуск из чата
                    // исполнителя гасит карточку «штаб перезапустил исполнителя»
                    FireResolveBlockerByTask(task, session.Id,
                        "штаб перезапустил исполнителя — блокер снят");
                    // S2d-4b2: чат исполнителя — через ту же маску, что карточка задачи
                    var executedView = ForCaller(executed, session, context.OwnerId);
                    return Json(new
                    {
                        id = executed.Id,
                        title = executed.Title,
                        status = executed.Status,
                        executorSessionId = executedView.LinkedSessionId,
                        executorChat = executedView.LinkedChat,
                        deviceWaitReason = executed.DeviceWaitReason,
                        // Устройство локального проекта офлайн (ADR-016, план §5): запуска не было
                        note = executed.DeviceWaitSince is not null
                            ? $"Исполнитель ещё не запущен: {executed.DeviceWaitReason ?? "устройство проекта недоступно"}. " +
                              "Задача ждёт устройство и стартует сама, когда оно выйдет в сеть (ожидание до 24 ч); повторно запускать не нужно."
                            : "Исполнитель запущен и работает в фоне — прогресс виден в связанной сессии и статусе задачи.",
                    });
                }
                catch (InvalidOperationException ex)
                {
                    // 400-семантика контроллера: запуск не состоялся
                    return Deny(ex.Message);
                }
            }

            case "tasks_start_feature":
            {
                // Старт фичи (B1; B4 — единый вход обеих дверей): гейты вызова и старт — один
                // InvokeAsync FeatureStartService; stdio-дверь (внутренний REST-адаптер) зовёт
                // его же — второй реализации вызова нет по построению.
                var outcome = await featureStarts.InvokeAsync(
                    context.OwnerId, session, persona,
                    arguments.Select(kv => kv.Key).ToList(),
                    StringArg(arguments, "projectId"),
                    StringArg(arguments, "title"),
                    OptionalArg(arguments, "briefText"),
                    OptionalArg(arguments, "briefNoteId"),
                    OptionalArg(arguments, "preferredRoute"));
                if (!outcome.Ok) return Deny(outcome.Error!);

                // B2: успешный ответ — started с фактическими ID (reserved наружу не едут:
                // до материализации идентификаторов нет); недоставленный инициатор — partial
                // с теми же ID и полями stage/code/retryable.
                return Json(FeatureStartService.ResponseBody(outcome)!);
            }

            case "tasks_change_route":
            {
                // Агентская смена маршрута фичи (M4, разрез 6fa30f10 §3). Порядок проверок 1–6 —
                // всё ДО записи, частичной записи нет; каждый отказ — текст инструмента (Deny),
                // без исключений наружу. Проверка покрытия до записи не доверяется: ApplyWorkflowChange
                // (M2) перепроверяет мандат и правила под замком (CAS, WorkflowChangeContext).
                var featureId = StringArg(arguments, "featureId");
                var reason = StringArg(arguments, "reason");
                if (featureId.Length == 0) return Deny("Нужен featureId эпика фичи");
                if (reason.Length == 0 || reason.Length > 500)
                    return Deny("reason — текст 1..500 символов: зачем агент просит смену маршрута");
                // skipped: ключа нет — null (построение наследует прежние пропуски того же шаблона,
                // семантика Build/B03); прислан — список id снимаемых optional-этапов
                var skippedArg = LabelsArg(arguments, "skipped");

                // 1. Эпик: виден в контексте вызова (владелец токена + скоуп; узкая рамка
                // обработана выше — NarrowDenied отрезает вызовы без заголовка вызывающего,
                // fail-closed). Чужая/не-эпик/не-владелец — один отказ: существование чужой
                // фичи не раскрываем (тот же смысл, что 404 REST).
                if (GetAccessible(context.OwnerId, projectId, allowed, featureId, narrow) is not { } epic
                    || epic.Role != TaskRoles.Feature)
                    return Deny($"Фича {featureId} не найдена");
                var actor = TurnActorId(session.Id, context.OwnerId);
                if (!FeatureOwnerGate.IsOwnerOf(access, actor, epic))
                    return Deny("Фича не найдена");

                // 2. Закрытая фича и неподтверждённый маршрут — отказ до построения
                if (epic.Status == TaskItemStatus.Done)
                    return Deny("Фича закрыта: смена маршрута невозможна");
                if (epic.Workflow is not { } current)
                    return Deny("Маршрут фичи ещё не подтверждён: агентская смена невозможна");

                // 3. Построение цели — общий билдер (Г1), тот же, что ручка confirm; templateId не
                // прислан — текущий шаблон (тогда разрешены только пропуски), gates: null — гейты
                // наследуются билдером, агент их не присылает в принципе
                var templateId = OptionalArg(arguments, "templateId") ?? current.TemplateId;
                var built = WorkflowRouteBuilder.Build(templates, epic, templateId, skippedArg, gates: null);
                if (built is WorkflowRouteBuilder.Result.Fail fail) return Deny(fail.Error);
                var done = (WorkflowRouteBuilder.Result.Done)built;
                var target = new FeatureWorkflow
                {
                    TemplateId = done.Entry.Template.Id,
                    Scope = done.Entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
                    Stages = done.Stages,
                    Skipped = done.Skipped,
                    Gates = done.AppliedGates,
                    ConfirmedVersion = done.Entry.Template.Version,
                    ConfirmedAt = DateTime.UtcNow,
                };

                // 4. Запреты §4 (WorkflowChangeRules.Check) — до всякой записи; те же правила
                // повторит ConfirmCore под замком для агентского источника
                var ruleErrors = WorkflowChangeRules.Check(current, target,
                    tasks.GetByOwner(context.OwnerId).Where(t => t.FeatureId == epic.Id).ToList());
                if (ruleErrors.Count > 0) return Deny(string.Join(" ", ruleErrors));

                // 5. Покрытие мандатом (Covers: активен, срок, база, цель, пропуски, не-делегированный
                // ход). Признак делегированности — тот же, что у DelegatedTurnGate: глубина хода
                // из реестра SessionManager (SessionStore.GetActiveTurnDelegation), не из заголовка
                var delegated = DenyOnDelegatedTurnAttribute.IsDelegated(
                    sessions.GetActiveTurnDelegation(session.Id, context.OwnerId));
                var mandate = epic.WorkflowMandate;
                var covered = WorkflowChangeRules.Covers(mandate, current, target, delegated, DateTime.UtcNow);

                if (covered)
                {
                    // 6а. Покрыто → применение по мандату (CAS и повторная проверка — внутри M2)
                    var applied = tasks.ApplyWorkflowChange(epic.Id, target, new WorkflowChangeContext
                    {
                        ExpectedFingerprint = WorkflowChangeRules.Fingerprint(current),
                        MandateId = mandate!.Id,
                        ActorUserId = actor,
                        SessionId = session.Id,
                        PersonaId = session.PersonaId,
                        Reason = reason,
                        Delegated = delegated,
                    });
                    // Отказ (устаревшая preparation, повтор одноразового мандата, правила под замком)
                    // — текст, без записи
                    if (!applied.Applied) return Deny($"{applied.Error} ({applied.Code})");
                    var written = applied.Epic ?? tasks.GetById(epic.Id)!;
                    await broadcaster.ToTaskBoard(context.OwnerId, written.ProjectId,
                        new TaskChangedMessage("updated", written));
                    return Json(new
                    {
                        outcome = "applied",
                        changeId = applied.ChangeId,
                        mandateId = mandate.Id,
                        route = written.Workflow,
                    });
                }

                // 6б. Не покрыто (мандата нет/не покрывает/делегированный ход) → заявка на решение
                // человека: одна pending на эпик, новая вытесняет прежнюю (superseded, M2)
                var submitted = tasks.SubmitWorkflowChangeRequest(epic.Id, new FeatureWorkflowChangeRequest
                {
                    RequestedAt = DateTime.UtcNow,
                    BySessionId = session.Id,
                    ActorUserId = actor,
                    PersonaId = session.PersonaId,
                    TemplateId = target.TemplateId,
                    Scope = target.Scope,
                    Skipped = [.. target.Skipped],
                    Reason = reason,
                    BaseFingerprint = WorkflowChangeRules.Fingerprint(current),
                    Fingerprint = WorkflowChangeRules.Fingerprint(target),
                });
                // Закрытая фича между проверкой и записью (гонка): отказ, заявка не записана
                if (!submitted.Applied) return Deny($"{submitted.Error} ({submitted.Code})");
                var request = (submitted.Epic ?? tasks.GetById(epic.Id)!)!.WorkflowChangeRequest!;

                // Уведомление владельцу: kind claude, диплинк на страницу фичи. Диплинк на задачу
                // фичи без проекта (такого в продуктовом пути нет, но fail-safe) — модалка календаря
                var url = epic.ProjectId is { Length: > 0 } pid
                    ? $"#/project/{pid}/feature/{epic.Id}"
                    : TaskUrl.Of(epic);
                try
                {
                    await notifications.SendAsync(context.OwnerId, new CreateNotificationRequest
                    {
                        Kind = "claude",
                        Type = "route_change_request",
                        Title = "Заявка агента на смену маршрута",
                        Body = $"«{epic.Title}»: агент просит сменить маршрут. Причина: {reason}",
                        Url = url,
                        ProjectId = epic.ProjectId,
                        TaskId = epic.Id,
                        Source = "Проект",
                        Tag = "Маршрут",
                    });
                }
                catch (Exception ex)
                {
                    // Уведомление — best-effort: заявка уже записана, потерю тоста не роняем вызов
                    log?.LogWarning(ex, "уведомление о заявке смены маршрута {Epic} не отправлено", epic.Id);
                }
                await broadcaster.ToTaskBoard(context.OwnerId, epic.ProjectId,
                    new TaskChangedMessage("updated", submitted.Epic!));
                return Json(new
                {
                    outcome = "requested",
                    requestId = request.Id,
                    // Дифф «было → стало» для карточки заявки (решение принимает человек)
                    diff = new
                    {
                        template = new { from = current.TemplateId, to = target.TemplateId },
                        skipped = new { from = current.Skipped, to = target.Skipped },
                        stagesAdded = target.Stages.Select(s => s.Id)
                            .Except(current.Stages.Select(s => s.Id), StringComparer.Ordinal).ToArray(),
                        stagesRemoved = current.Stages.Select(s => s.Id)
                            .Except(target.Stages.Select(s => s.Id), StringComparer.Ordinal).ToArray(),
                    },
                });
            }

            case "tasks_delete":
            {
                var id = StringArg(arguments, "id");
                if (GetAccessible(context.OwnerId, projectId, allowed, id, narrow) is not { } task)
                    return Deny($"Задача {id} не найдена или недоступна в этом контексте.");
                // Право удаления (F2-T1) — тот же, что у REST DELETE: автор задачи или её
                // владелец. Агент участника пишет под токеном арендатора, поэтому авторство
                // меряется по АКТОРУ хода (единый источник — реестр SessionManager), а не по
                // токену: иначе агент редактора удалял бы чужие задачи шире, чем человеку-
                // редактору (правило «агент не больше человека»). Актор совпадает с арендатором
                // или неизвестен — права арендатора, как раньше (тот же fail-closed, что у
                // гейта актора S2c-6). Отказ — тем же машинным кодом, что REST-ответ.
                var actor = TurnActorId(session.Id, context.OwnerId);
                if (actor != context.OwnerId && task.CreatedByUserId != actor)
                    return Deny($"{TaskAuthorGate.DeniedText} ({TaskAuthorGate.ErrorCode})");
                // W4-HOLD-N (хвост R-N п.3): та же страховка, что у REST-удаления: MCP-путь
                // её обходил — удалённый на паузе эпик/шаг оставлял чат «вечным».
                executor.RestoreFrozenChatsBeforeDelete(task);
                tasks.Delete(id);
                await broadcaster.ToTaskBoard(context.OwnerId, task.ProjectId, new TaskChangedMessage("deleted", task));
                return Text($"Задача {id} удалена.");
            }

            case "tasks_add_subtask":
            {
                // Подзадачи обновляются списком целиком: читаем, добавляем, сохраняем
                var taskId = StringArg(arguments, "taskId");
                if (GetAccessible(context.OwnerId, projectId, allowed, taskId, narrow) is not { } task)
                    return Deny($"Задача {taskId} не найдена или недоступна в этом контексте.");
                var subtasks = task.Subtasks
                    .Select(s => new UpdateSubtaskRequest(s.Id, s.Title, s.IsDone)).ToList();
                subtasks.Add(new UpdateSubtaskRequest("", StringArg(arguments, "title"), false));
                // Дефект-в-Done с пустым verification бросает EnsureVerificationOnClose — здесь
                // это не наша ошибка, а валидный запрет. Пробрасываем как Deny, чтобы клиент
                // получил текст правила, а не 500 (находка minor-ревью Глеба).
                TaskItem? updated;
                try
                {
                    updated = tasks.Update(taskId, new UpdateTaskRequest(Subtasks: subtasks));
                }
                catch (InvalidOperationException ex)
                {
                    return Deny(ex.Message);
                }
                if (updated is null) return Deny($"Задача {taskId} не найдена.");
                await broadcaster.ToTaskBoard(context.OwnerId, updated.ProjectId, new TaskChangedMessage("updated", updated));
                // id подзадач нужны следующему tasks_toggle_subtask — список показываем всегда
                return MutationJson(ForCaller(updated, session, context.OwnerId), arguments, "subtasks");
            }

            case "tasks_toggle_subtask":
            {
                var taskId = StringArg(arguments, "taskId");
                if (GetAccessible(context.OwnerId, projectId, allowed, taskId, narrow) is not { } task)
                    return Deny($"Задача {taskId} не найдена или недоступна в этом контексте.");
                var subtaskId = StringArg(arguments, "subtaskId");
                var subtaskTitle = StringArg(arguments, "subtaskTitle");
                var isDone = arguments["isDone"] is JsonValue b && b.TryGetValue<bool>(out var v) && v;
                bool Match(TaskSubtask s) =>
                    (subtaskId.Length > 0 && s.Id == subtaskId)
                    || (subtaskTitle.Length > 0 && s.Title == subtaskTitle);
                if (!task.Subtasks.Any(Match))
                    return Deny("Подзадача не найдена — проверьте subtaskId/subtaskTitle через tasks_get");
                var subtasks = task.Subtasks
                    .Select(s => Match(s) ? new UpdateSubtaskRequest(s.Id, s.Title, isDone) : new UpdateSubtaskRequest(s.Id, s.Title, s.IsDone))
                    .ToList();
                TaskItem? updated;
                try
                {
                    updated = tasks.Update(taskId, new UpdateTaskRequest(Subtasks: subtasks));
                }
                catch (InvalidOperationException ex)
                {
                    return Deny(ex.Message);
                }
                if (updated is null) return Deny($"Задача {taskId} не найдена.");
                await broadcaster.ToTaskBoard(context.OwnerId, updated.ProjectId, new TaskChangedMessage("updated", updated));
                // id подзадач нужны следующему tasks_toggle_subtask — список показываем всегда
                return MutationJson(ForCaller(updated, session, context.OwnerId), arguments, "subtasks");
            }

            case "tasks_find_duplicate":
            {
                var title = StringArg(arguments, "title");
                if (string.IsNullOrWhiteSpace(title)) return Deny("Нужно название задачи");
                var projectIdForAi = projectId is not null
                    && projects.GetById(projectId)?.OwnerId == context.OwnerId ? projectId : null;
                // Ключевые слова заголовка (≥4 букв) для дешёвого предотбора кандидатов —
                // тот же предфильтр, что REST-эндпоинт
                var words = System.Text.RegularExpressions.Regex
                    .Matches(title.ToLowerInvariant(), @"\p{L}{4,}")
                    .Select(m => m.Value).ToHashSet();
                var candidates = tasks.GetByOwner(context.OwnerId)
                    .Where(t => t.ProjectId == projectIdForAi && !string.IsNullOrWhiteSpace(t.Title))
                    .Where(t => words.Count == 0 || words.Any(w => t.Title.ToLowerInvariant().Contains(w)))
                    .Take(20).Select(t => (t.Id, t.Title)).ToList();
                try
                {
                    // projectIdForAi — проект задачи: B5, по нему раннер пропускает
                    // запрещённого провайдера в локальном проекте
                    var r = await ai.FindDuplicateAsync(context.OwnerId, title.Trim(),
                        OptionalArg(arguments, "description"), candidates, ct, projectId: projectIdForAi);
                    return Json(new { duplicateId = r.Id, reason = r.Reason });
                }
                catch (InvalidOperationException ex) { return Deny(ex.Message); }
            }

            default:
                throw new ArgumentException($"Неизвестный инструмент: {tool}", nameof(tool));
        }
    }

    // --- Маршрут: /mcp/tasks/{sessionId} ---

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
    /// Резолв хвоста в сессию ВЛАДЕЛЬЦА токена + её живые права. Чужая или несуществующая
    /// сессия — отказ; персона чата без права на tasks-сервер (живая формула
    /// SessionManager.TasksMcpEnabled) — отказ: права проверяются на каждый вызов, а не
    /// только при построении контекста адаптера.
    /// </summary>
    private bool TryResolve(McpToolCallContext context,
        out Session session, out Persona? persona, [System.Diagnostics.CodeAnalysis.NotNullWhen(false)] out string? error)
    {
        session = null!;
        persona = null;
        if (!TryParseRoute(context.RouteTail, out var sessionId))
        {
            error = "Некорректный маршрут сервера задач — вызов отклонён.";
            return false;
        }
        var owned = sessions.GetOwned(sessionId, context.OwnerId);
        if (owned is null)
        {
            error = "Чат-вызыватель не найден или принадлежит другому владельцу — доступ к задачам закрыт.";
            return false;
        }
        session = owned;
        persona = session.PersonaId is { } pid ? personas.Get(pid, context.OwnerId) : null;
        if (!sessions.TasksMcpEnabled(context.OwnerId, session, persona))
        {
            error = "Сервер задач недоступен этой персоне (привязка tool:tasks выключена). "
                + "Попроси пользователя включить её.";
            return false;
        }
        error = null;
        return true;
    }

    private const string NarrowText =
        "Недоступно в общем проекте: задачи доступны только из проекта этого чата.";

    // Отказ узкой рамки. Чат вне проекта (личные задачи владельца), список проектов, поиск по всем
    // задачам, scope=all и чужой projectId закрыты; текст фиксированный, без id из аргументов.
    private static bool NarrowDenied(string tool, JsonObject arguments, string? projectId) =>
        projectId is null
        || tool is "tasks_list_projects" or "tasks_search"
        || (tool == "tasks_list" && StringArg(arguments, "scope") == "all")
        // ContainsKey, а не проверка на null: явный "projectId": null и пустая строка в update значат
        // «сделать личной» (StringArg отдаёт ""), и рамку не проходят
        || (arguments.ContainsKey("projectId") && StringArg(arguments, "projectId") != projectId)
        // Старт фичи в узкой рамке — только в проект чата (разрез §2: кросс-проектный вызов закрыт);
        // projectId обязателен, пустой target в узкой рамке тоже отказ
        || (tool == "tasks_start_feature"
            && StringArg(arguments, "projectId") != projectId);

    private static IReadOnlyCollection<string> AllowedProjectIds(string? projectId,
        IReadOnlyList<(string ProjectId, bool ReadOnly)> extraScopes)
    {
        var set = extraScopes.Select(s => s.ProjectId).ToHashSet(StringComparer.Ordinal);
        if (projectId is not null) set.Add(projectId);
        return set;
    }

    // Проект доступен для ЧТЕНИЯ (текущий или любая привязка, включая readonly). Личный
    // контекст (проекта нет) — сужения нет вовсе: владение перепроверяет каждый вызов
    private static string? ReadDenied(string? projectId, IReadOnlyCollection<string> allowed, string target)
    {
        if (projectId is null || target == projectId) return null;
        return allowed.Contains(target)
            ? null
            : $"Нет доступа к проекту {target} — нужна привязка ProjectTasks персоне (см. tasks_list_projects).";
    }

    // Проект доступен для ЗАПИСИ (текущий или полная — не readonly — привязка). Начинает с
    // ReadDenied — точный эквивалент stdio assertProjectWritable: без первой проверки пустое
    // readonly-множество разрешало запись в проект БЕЗ привязки вовсе (блокер приёмки волны 2.1)
    private static string? WriteDenied(string? projectId, IReadOnlyCollection<string> allowed,
        IReadOnlySet<string> extraReadOnly, string target)
    {
        var readDenied = ReadDenied(projectId, allowed, target);
        if (readDenied is not null) return readDenied;
        if (projectId is null || target == projectId) return null;
        return extraReadOnly.Contains(target)
            ? $"Доступ к проекту {target} только для чтения (привязка ProjectTasks с readonly) — создавать/менять задачи нельзя."
            : null;
    }

    // Резолв username → id человека-исполнителя (S2b-2b). Круг — участники проекта задачи:
    // id владельца плюс строки Members, через IProjectAccess — ту же точку решения, что
    // держит REST-дверь TasksController.Update: две двери на один вход отвечают одинаково
    // (вне круга и для участника с выключенным флагом — тот же отказ). Личной задаче чужого
    // круга нет: у неё нет проекта, чьим участником можно быть; её владелец — сам вызывающий,
    // и его id дальше равен «снять» (TaskManager: id арендатора = сброс поля).
    private (string? UserId, TaskManager.TaskAssigneeDeniedException? Denied) ResolveAssigneeUsername(
        string? targetProjectId, string callerUserId, string username)
    {
        var user = users.FindByUsername(username);
        if (user is null) return (null, NotMember());
        if (targetProjectId is null)
            return user.Id == callerUserId ? (user.Id, null) : (null, NotMember());
        var scope = access.Resolve(user.Id, targetProjectId, ProjectRight.Read);
        if (scope is null) return (null, NotMember());
        if (scope.Role == ProjectRole.Reader)
            return (null, new TaskManager.TaskAssigneeDeniedException(TaskManager.ReaderNotAssignableCode,
                "Читателя назначить исполнителем нельзя: он только смотрит задачи"));
        return (user.Id, null);

        TaskManager.TaskAssigneeDeniedException NotMember() =>
            new(TaskManager.AssigneeNotMemberCode,
                $"«{username}» не участник проекта задачи: исполнителем можно назначить её владельца или участника");
    }

    // Текст отказа назначения: сообщение + машинный код из словаря TaskManager (тот же, что
    // несёт ответ 400 REST-двери) — по коду вызывающий видит, какую ветку править
    private static string AssigneeDeniedText(TaskManager.TaskAssigneeDeniedException ex) =>
        $"{ex.Message} ({ex.Code})";

    // Задача видна в контексте: без проекта чата — весь воркспейс владельца; личные задачи
    // (без проекта) видны из любого чата; проектные — только из доступных проектов
    // В узкой рамке (общий проект) личные задачи арендатора/владельца вне рамки: у чата есть проект
    private static bool InScope(string? projectId, IReadOnlyCollection<string> allowed, TaskItem t, bool narrow)
    {
        if (projectId is null) return true;
        if (t.ProjectId is null) return !narrow;
        return allowed.Contains(t.ProjectId);
    }

    // Задача по id: владение + видимость в контексте (закрывает доступ к чужим проектам по id)
    private TaskItem? GetAccessible(string ownerId, string? projectId, IReadOnlyCollection<string> allowed, string id, bool narrow)
    {
        var task = tasks.GetById(id);
        if (task is null || task.OwnerId != ownerId) return null;
        if (narrow && task.ProjectId is null) return null;
        if (projectId is not null && task.ProjectId is not null && !allowed.Contains(task.ProjectId)) return null;
        return task;
    }

    // Чтение (tasks_get): точное совпадение + префиксный поиск. Возвращает (задача, кандидаты):
    // задача != null — найдена (точно, либо по префиксу с ровно одним совпадением);
    // кандидаты != null — неоднозначный префикс (несколько совпадений), задача null.
    // Запись (update/complete/delete/сабтаски) идёт через GetAccessible — полным id: ошибка
    // в записи стоит дороже, чем в чтении, поэтому префикс туда не пускаем.
    private (TaskItem? Task, IReadOnlyList<TaskItem>? Candidates) GetForRead(
        string ownerId, string? projectId, IReadOnlyCollection<string> allowed, string id, bool narrow)
    {
        if (GetAccessible(ownerId, projectId, allowed, id, narrow) is { } exact) return (exact, null);
        if (!LooksLikeIdPrefix(id)) return (null, null);
        // Того же владельца, видимые в контексте (InScope), id начинается с префикса (без учёта регистра)
        var candidates = tasks.GetByOwner(ownerId)
            .Where(t => InScope(projectId, allowed, t, narrow) && t.Id.StartsWith(id, StringComparison.OrdinalIgnoreCase))
            .ToList();
        return candidates.Count switch
        {
            1 => (candidates[0], null),
            > 1 => (null, candidates),
            _ => (null, null),
        };
    }

    // Префикс id: только hex-символы и '-', длина >= 8 (короче — слишком общий, риск неоднозначности)
    private static bool LooksLikeIdPrefix(string id) =>
        id.Length >= 8 && id.All(c =>
            c == '-' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'));

    private static string? TaskDenied(string? projectId, IReadOnlyCollection<string> allowed, TaskItem task,
        bool narrow)
    {
        if (narrow && task.ProjectId is null) return NarrowText;
        if (projectId is null || task.ProjectId is null) return null;
        return allowed.Contains(task.ProjectId)
            ? null
            : $"Задача {task.Id} недоступна в этом контексте — она принадлежит другому проекту.";
    }

    // Актор идущего хода чата-вызывателя (тот же реестр SessionManager, что читает гейт актора
    // S2c-6): агент участника пишет под сервисным токеном арендатора, поэтому решение
    // «владелец / не владелец» меряется актором хода, а не токеном — иначе агент редактора мог бы
    // больше человека-редактора. Актор не назван (фон, внутренний ход без инициатора) — права
    // арендатора, как в двери удаления (F2-T1): их уже держит гейт актора на составе инструментов.
    private string TurnActorId(string sessionId, string tenantOwnerId) =>
        sessions.GetTurnActor(sessionId, tenantOwnerId) ?? tenantOwnerId;

    // B4 (R-B4 минор 1): право на голос фичи — белый список видов связи {curator, orchestrator}
    // (ADR-031 §4), а не «не executor». «Не executor» молча дал бы право новому виду членства,
    // который Б2 добавит в BuildDetailed («key», цепочка ключевого чата): здесь право даёт только
    // явный вход в список, всё остальное — включая будущие виды — отказ.
    internal static bool CanWriteFeatureVoice(FeatureChatMembership.Link link) =>
        link.Kind is "curator" or "orchestrator";

    // Тестовый шов (R-DB B4 минор 1; сузён R-B11B12 минор 2): подмена ОДНОЙ связи членства
    // (session, feature) для гейта голоса — не всей карты, как было раньше, и не всей карты она
    // касается: шов может и ВЫДАТЬ право (тот же приём, что SendOverride/OpenBlockerLookup —
    // свойство { get; set; }, боевой путь при null). Тест подставляет связь вида вне белого списка
    // и не «executor»: решение гейта идёт через CanWriteFeatureVoice, и тест закрепляет вызов
    // предиката из гейта, а не предикат изолированно.
    internal Func<string, string, FeatureChatMembership.Link?>? TestVoiceLinkOverride { get; set; }

    private static IEnumerable<TaskItem> ApplyFilters(IEnumerable<TaskItem> source, JsonObject arguments)
    {
        var from = StringArg(arguments, "from");
        if (from.Length > 0)
            source = source.Where(t => t.DueDate is not null && string.Compare(t.DueDate, from, StringComparison.Ordinal) >= 0);
        var to = StringArg(arguments, "to");
        if (to.Length > 0)
            source = source.Where(t => t.DueDate is not null && string.Compare(t.DueDate, to, StringComparison.Ordinal) <= 0);
        if (ParseEnum<TaskItemStatus>(arguments, "status") is { } s)
            source = source.Where(t => t.Status == s);
        if (ParseEnum<TaskItemPriority>(arguments, "priority") is { } p)
            source = source.Where(t => t.Priority == p);
        if (ParseEnum<TaskItemAssignee>(arguments, "assignee") is { } a)
            source = source.Where(t => t.Assignee == a);
        // Фича: сам эпик (Id) и задачи с этим FeatureId. Работает поверх выборки владельца и
        // InScope вызывающего — чужую фичу по её id не прочитать.
        var featureId = StringArg(arguments, "featureId");
        if (featureId.Length > 0)
            source = source.Where(t => t.Id == featureId || t.FeatureId == featureId);
        return source;
    }

    // Окно закрытых по умолчанию: две недели — горизонт, в котором агенты реально сверяются с
    // недавно закрытым (отчёты, ревью); замер 22.10: без окна tasks_list отдавал 6,2 МБ при 6237
    // закрытых из 6968 задач.
    internal const int DefaultDoneDays = 14;

    // Потолок выдачи tasks_list после всех фильтров (≈ 100 КБ ответа вместо мегабайт).
    internal const int ListLimit = 300;

    // Окно закрытых: действует, только если нет ни status, ни featureId, ни from/to; doneDays его переопределяет
    // (0 — без закрытых, all — все закрытые). Граница полуоткрытая: CompletedAt >= now - N дней.
    private static IEnumerable<TaskItem> ApplyDoneWindow(IEnumerable<TaskItem> source, JsonObject arguments)
    {
        // Модель может прислать и число, и строку
        var raw = arguments["doneDays"] is JsonValue dv && dv.TryGetValue<int>(out var di) ? di.ToString() : StringArg(arguments, "doneDays");
        int? days;
        if (raw.Length > 0)
        {
            if (raw.Equals("all", StringComparison.OrdinalIgnoreCase)) return source;
            days = int.TryParse(raw, out var n) && n >= 0 ? n : DefaultDoneDays;
        }
        else if (StringArg(arguments, "status").Length > 0 || StringArg(arguments, "featureId").Length > 0
                 || StringArg(arguments, "from").Length > 0 || StringArg(arguments, "to").Length > 0)
            return source;
        else
            days = DefaultDoneDays;

        var border = DateTime.UtcNow.AddDays(-days.Value);
        return source.Where(t => t.Status != TaskItemStatus.Done
            || (days.Value > 0 && t.CompletedAt is { } c && c >= border));
    }

    // Краткий список с потолком: при обрезке первым элементом идёт {id: null, note} — массив
    // остаётся массивом, потребители не ломаются (обёртка {note, tasks} сломала бы прямой разбор).
    private static McpToolCallResult BriefList(IEnumerable<TaskItem> source)
    {
        var all = source.ToList();
        if (all.Count <= ListLimit) return Json(all.Select(Brief).ToList());
        var result = new List<object>(ListLimit + 1)
        {
            new
            {
                id = (string?)null,
                note = $"показано {ListLimit} из {all.Count}; сузь фильтр (status, from/to, doneDays) или ищи через tasks_search",
            },
        };
        result.AddRange(all.Take(ListLimit).Select(Brief));
        return Json(result);
    }

    // Компактное представление задачи для списков — как у stdio-ветки
    private static object Brief(TaskItem t) => new
    {
        t.Id, t.Title, t.Status, t.Priority,
        t.DueDate, t.DueTime, t.ReminderMinutes,
        // Правило повторения показываем, только если оно активно
        recurrence = t.Recurrence is { Type: not TaskRecurrenceType.None } r ? r : null,
        t.Assignee,
        t.PersonaId, t.ProjectId, t.ColumnId, t.CompletedAt,
        // Вид карточки: task — обычная, defect — дефект (правила DefectRules)
        kind = t.Kind,
        // Признак наличия вердикта: true, если дефект закрыт через Verification.
        // Outcome == closedWithoutCheck (без Verification) выдаёт false: дизъюнкция закрытого
        // дефекта опирается на Verification ИЛИ Outcome (DefectRules).
        hasVerification = t.Verification is not null,
        // Исход дефекта: closedWithoutCheck у закрытого внутренним путём, null — обычная
        // задача или дефект, закрытый через verification. В списке отличим
        // "закрыт без проверки" от "вообще закрыт без указания способа".
        outcome = t.Outcome,
        t.Labels,
        subtasks = $"{t.Subtasks.Count(s => s.IsDone)}/{t.Subtasks.Count}",
    };

    // --- Ответы и аргументы ---

    private static McpToolCallResult Text(string text) => new(text);

    private static McpToolCallResult Json<T>(T value) =>
        new(JsonSerializer.Serialize(value, JsonOpts));

    // S2c-9 (доработка ревью): ответ любого инструмента, возвращающего карточку, проходит одну
    // точку проекции: актор идущего хода не арендатор — вид участника (TaskView), как в REST и в
    // tasks_get. Актор — из реестра хода (GetTurnActor), не из заголовка: токен арендатора, а ход
    // принадлежит участнику; актор неизвестен (фон) — права арендатора (разрез §2). Проецируется
    // только ответ: запись задачи и гейты инструментов здесь не меняются (гейт актора — S2c-6).
    //
    // S2d-4b2: плюс маска чужих приватных чатов задачи (ChatRefs.For, та же функция, что в REST) —
    // для ВСЕХ ролей, включая арендатора. Зритель — актор хода; актор неизвестен — пустой id,
    // и маска судит только приватность: приватные закрыты, общие отдаются как есть (DEF-83e3).
    private TaskItem ForCaller(TaskItem task, Session session, string ownerId) =>
        ForActorMasked(task, ownerId, sessions.GetTurnActor(session.Id, ownerId), sessions, projects);

    // internal — для юнит-теста без хоста.
    internal static TaskItem ForActorMasked(TaskItem task, string ownerId, string? actor,
        ISessionDirectory chats, IProjectManager projectCatalog)
    {
        var view = TaskView.ForActor(task, ownerId, actor);
        // Маска правит копию, а не запись стора: ForActor арендатору отдаёт сам объект.
        if (ReferenceEquals(view, task)) view = TaskView.CopyOf(task);
        return TaskView.MaskForeignChats(view, chats, projectCatalog, ChatAudience.Viewer(actor ?? ""));
    }

    // Ответ tasks_get: JSON задачи и — только у эпика фичи — дописанный блок «Сверка трекера».
    // Расхождения не пересчитываем: тот же проектор и та же функция, что у REST-страницы фичи
    // (ProjectFull → FeatureTracker), одна точка правды (TR-B1c). Сервер их только показывает —
    // чинит оркестратор (колонка «Кто чинит» разреза 26.10), поэтому здесь нет ни правок, ни
    // напоминаний. Пустой список назван явно: молчание читалось бы как «не смотрели».
    // Роль не feature — ответ прежний, байт в байт.
    private McpToolCallResult TaskJson(TaskItem task, string ownerId, bool compact = false)
    {
        var json = compact
            ? TasksCompactView.ForRead(JsonSerializer.SerializeToNode(task, JsonOpts)!.AsObject()).ToJsonString(JsonOpts)
            : JsonSerializer.Serialize(task, JsonOpts);
        if (task.Role != TaskRoles.Feature) return new McpToolCallResult(json);

        var issues = features.ProjectFull(task.Id, ownerId, FeatureChatDoor.Snapshot(sessions, ownerId))
            ?.Tracker ?? [];
        var body = issues.Count == 0
            ? "Сверка трекера: расхождений нет"
            : "Сверка трекера:\n" + string.Join("\n", issues.Select(i =>
                $"{i.Kind} · {i.TaskId ?? "—"} · {i.StepRef ?? "—"} · " +
                (i.Since is { } since ? since.ToString("yyyy-MM-dd HH:mm") + " UTC" : "—")));
        return new McpToolCallResult(json + "\n\n" + body);
    }

    // Закрытие/возобновление эпика фичи — только человеком: сам предикат в спинке
    // (FeatureTurnGate, Core), здесь только параметры MCP-двери: всегда сервисный токен,
    // сессия-вызывающий известна, вызов без неё — отказ (fail-closed).
    private bool DenyFeatureClose(Session session, string ownerId) =>
        FeatureTurnGate.DenyFeature(true, session, session.Id,
            () => !DelegatedTurnGate.Decide(sessions, ownerId, session.Id, "Закрытие/возобновление фичи",
                alsoWhenExecutorSuppressed: false,
                failOpenWhenUnknown: false).Allowed);

    private static McpToolCallResult Deny(string text) => new(text, IsError: true);

    // Ответ tasks_complete: сериализованная карточка + мягкое предупреждение (отдельное поле
    // warning, НЕ notes), если ревью/проверку/финал фичи закрыли без вердикта — карточка его
    // не покажет, а блокировать закрытие ради UI нельзя (разрез §5). Строка и условие — общие
    // с REST (FeatureVerdict.Warning, Core): одна точка правды. Сериализация — теми же
    // JsonOpts, что Json<T>: кириллица без \u-экранирования, enum'ы camelCase.
    private McpToolCallResult CompleteResponse(TaskItem task, JsonObject arguments)
    {
        var json = MutationCard(task, arguments)
            ?? JsonNode.Parse(JsonSerializer.Serialize(task, JsonOpts))!.AsObject();
        // B1: подавление подсказки «нет вердикта» у этапа поиска живёт в FeatureVerdict.Warning
        // (явный флаг NoVerdict слепка) — одна точка правды для обеих дверей.
        if (FeatureVerdict.Warning(task) is { } warning)
            json["warning"] = warning;
        return new(json.ToJsonString(JsonOpts));
    }

    // Сессия-вызыватель — чат-исполнитель другой задачи T, ждущий результата (планировщик, QA):
    // новая задача докладывает туда же, куда докладывает T, а не этой сессии, которая по правилу
    // «решать нечего» промолчит. Не исполнитель (обычный чат, человек) — null, адресат прежний.
    // Адресат должен принадлежать владельцу вызова: чужая/несуществующая сессия — null.
    private string? InheritedReportTarget(string callerSessionId, string ownerId) =>
        InheritedReportTarget(callerSessionId, ownerId, tasks.GetBySession, id => sessions.GetById(id) is { } s
            && sessions.ResolveOwnerId(s) == ownerId);

    internal static string? InheritedReportTarget(string callerSessionId, string ownerId,
        Func<string, TaskItem?> taskBySession, Func<string, bool> isOwnedSession)
    {
        if (taskBySession(callerSessionId) is not { } parent || !TaskExecutionService.IsAwaitingResult(parent))
            return null;
        var target = parent.ReportToSessionId ?? parent.ExecutorLaunchedBySessionId ?? parent.SourceSessionId;
        if (string.IsNullOrEmpty(target) || target == callerSessionId || !isOwnedSession(target))
            return null;
        return target;
    }

    private static string StringArg(JsonObject arguments, string name) =>
        arguments[name] is JsonValue value && value.TryGetValue<string>(out var text) ? text : "";

    private static string? OptionalArg(JsonObject arguments, string name)
    {
        var value = StringArg(arguments, name);
        return value.Length == 0 ? null : value;
    }

    private static T? ParseEnum<T>(JsonObject arguments, string name) where T : struct, Enum
    {
        var raw = StringArg(arguments, name);
        return raw.Length > 0 && Enum.TryParse<T>(raw, true, out var parsed) ? parsed : null;
    }

    private static int? NullableIntArg(JsonObject arguments, string name) =>
        arguments[name] is JsonValue v && v.TryGetValue<int>(out var i) ? i : null;

    // Список строк: null — ключа нет (не менять), список — ключ есть (даже пустой массив =
    // ОЧИСТИТЬ). Раньше пустой массив отдавал null, и снятие меток/linkedFiles молча
    // не выполнялось (блокер приёмки волны 2.1)
    private static List<string>? LabelsArg(JsonObject arguments, string name = "labels") =>
        arguments[name] is not JsonArray arr ? null
            : arr.Where(t => t is JsonValue v && v.TryGetValue<string>(out _))
                .Select(t => t!.GetValue<string>()).ToList();

    // Структурный список шагов плана: null — ключа нет (не менять), массив = задать целиком
    // (даже пустой = очистить). Элемент — объект {stepRef, title, lane}. Major 4: знаменатель
    // не должен молчать — не-массив (ключ есть, но не массив) и не-объект в массиве → явный
    // отказ (InvalidOperationException → Deny), а не тихий «не менять»/пустой список:
    // planSteps:["B1","F1"] раньше давал пустой список без isError, planSteps:{...} — «не менять».
    private static List<PlannedStep>? PlanStepsArg(JsonObject arguments)
    {
        if (arguments["planSteps"] is not JsonArray arr)
        {
            // null — ключа нет (не менять); прочее (объект/строка/число) — кривой вход
            if (arguments["planSteps"] is null) return null;
            throw new InvalidOperationException("planSteps: ожидался массив шагов {stepRef, title, lane, kind, acceptance}.");
        }
        var result = new List<PlannedStep>();
        foreach (var node in arr)
        {
            // Не-объект в массиве (строка/число/null) — отказ, а не тихий пропуск (major 4)
            if (node is not JsonObject obj)
                throw new InvalidOperationException("planSteps: каждый шаг — объект {stepRef, title, lane, kind, acceptance}.");
            result.Add(new PlannedStep
            {
                StepRef = StringArg(obj, "stepRef"),
                Title = StringArg(obj, "title"),
                Lane = OptionalArg(obj, "lane"),
                Kind = OptionalArg(obj, "kind"),
                // Трассировка (разрез «требования фичи и сходимость» §1, шаг 2B): id требований
                // эпика (R1…Rn), которые step закрывает. Пустой массив — null (связей нет).
                // Сверка ссылок с эпиком — на двери (PlanStepLinksDenied) до записи.
                Acceptance = LabelsArg(obj, "acceptance") is { Count: > 0 } acc ? acc : null,
            });
        }
        return result;
    }

    // Сверка ссылок planSteps[].acceptance с эпиком (разрез «требования фичи и сходимость»
    // §1, шаг 2B): id требований (R1…Rn) меряются на MCP-двери ДО первой записи —
    // невалидная ссылка (нет featureId, эпик не найден, чужой владелец, неизвестный R)
    // — штатный отказ 400 (Deny), без частичной записи. Ссылки критериев acceptance
    // сверяет TaskManager.ValidateCovers на всех дверях; ссылки шагов плана — новое поле
    // шага 2B, их меряет дверь (здесь) и раздача волны (TeamWaveService — до артефакта
    // и step-задач). Семантика отказов повторяет ValidateCovers.
    private static string? PlanStepLinksDenied(TaskManager tasks, string? featureId,
        List<PlannedStep>? steps, string ownerId)
    {
        if (steps is null || !steps.Any(s => s.Acceptance is { Count: > 0 })) return null;
        if (featureId is null)
            return "planSteps.acceptance (покрытие) доступен только задачам внутри фичи: featureId не задан.";
        if (tasks.GetById(featureId) is not { } epic)
            return $"planSteps.acceptance: фича не найдена — задача-эпик «{featureId}» не существует.";
        if (epic.OwnerId != ownerId)
            return "planSteps.acceptance: эпик принадлежит другому владельцу.";
        var known = epic.Acceptance.Select(c => c.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var s in steps)
            foreach (var r in s.Acceptance ?? [])
                if (!known.Contains(r))
                    return $"planSteps.acceptance: неизвестное требование «{r}» (шаг «{s.StepRef}»): "
                        + "у эпика нет такого критерия приёмки.";
        return null;
    }

    private static List<CreateSubtaskRequest>? SubtasksArg(JsonObject arguments) =>
        arguments["subtasks"] is JsonArray arr && arr.Count > 0
            ? arr.Select(t => new CreateSubtaskRequest(t?.GetValue<string>() ?? "")).ToList()
            : null;

    private static TaskRecurrence? RecurrenceArg(JsonObject arguments) =>
        arguments["recurrence"] is not JsonObject rec ? null :
        Enum.TryParse<TaskRecurrenceType>(StringArg(rec, "type"), true, out var type)
            ? new TaskRecurrence
            {
                Type = type,
                Interval = NullableIntArg(rec, "interval") ?? 1,
                Weekdays = rec["weekdays"] is JsonArray days && days.Count > 0
                    ? days.Where(d => d is JsonValue dv && dv.TryGetValue<int>(out _))
                        .Select(d => d!.GetValue<int>()).ToList()
                    : null,
                Until = OptionalArg(rec, "until"),
            }
            : null;

    // Вид карточки: enum задач/дефектов. null — ключа нет (не менять при update).
    // При update принимает значения ровно из KindSchema — мусорные строки отбрасываем как
    // «не передано» (парсер stdio-ветки делает то же самое).
    private static TaskKind? KindArg(JsonObject arguments) =>
        ParseEnum<TaskKind>(arguments, "kind");

    // Шаги воспроизведения: парсим объект целиком (null, "", отсутствующие поля едут как null).
    // null на update = «не менять» (как у RecurrenceArg). Допускается и пустой объект {} —
    // клиент стёр шаги, дефект без Repro вполне валиден до попадания в review-колонку.
    private static DefectRepro? ReproArg(JsonObject arguments) =>
        arguments["repro"] is not JsonObject rep ? null : new DefectRepro
        {
            Steps = OptionalArg(rep, "steps"),
            Expected = OptionalArg(rep, "expected"),
            Actual = OptionalArg(rep, "actual"),
        };

    // Вердикт проверки: клиент шлёт notes и verdict. VerifiedAt и PersonaId подставляет
    // сервер из сессии вызова (X-Caller-Session-Id у REST-пути, хвост-сессия у MCP). null —
    // ключа нет, не менять. verdict — исход витка (TaskVerdicts): accepted · accepted_with_remarks
    // · returned · withdrawn; null = старая семантика «проверено».
    private static TaskVerification? VerificationArg(JsonObject arguments) =>
        arguments["verification"] is not JsonObject ver ? null : new TaskVerification
        {
            Notes = OptionalArg(ver, "notes"),
            Verdict = OptionalArg(ver, "verdict"),
            ReturnReason = OptionalArg(ver, "returnReason"),
        };

    // Оценка оркестратора: null — ключа нет, не объект или оценка пуста (ни срока, ни remaining); поля как в схеме featureEstimate. Старые
    // done/total/inProgress/percent принимаются и отбрасываются: процент — только из run.stepProgress.
    private static FeatureEstimate? FeatureEstimateArg(JsonObject arguments)
    {
        if (arguments["featureEstimate"] is not JsonObject est) return null;
        return new FeatureEstimate(
            LabelsArg(est, "remaining") ?? [], NullableIntArg(est, "etaMinutes"), OptionalArg(est, "why"),
            // FS-O1: оценка итога шагов; диапазон — Validate, сдвиг сверх порога — гейт TaskManager.
            NullableIntArg(est, "expectedSteps")).Normalize().NullIfEmpty();
    }

    // Критерии приёмки: [{id?, text, covers?}]; id пустой — присвоит TaskManager. covers — id
    // требований фичи (Acceptance-критерии эпика, R1…Rn), которые критерий закрывает
    // (разрез «требования фичи и сходимость» §1, шаг 2B): сверка с эпиком — TaskManager.
    // ValidateCovers (неизвестный/чужой R — отказ 400 до записи). Пустой массив covers —
    // NormalizeCovers сводит в null (критерий без трассировки). null — ключа нет, не менять
    private static List<AcceptanceCriterion>? AcceptanceArg(JsonObject arguments) =>
        arguments["acceptance"] is not JsonArray arr ? null
            : arr.OfType<JsonObject>()
                .Select(o => new AcceptanceCriterion(OptionalArg(o, "id") ?? "", OptionalArg(o, "text") ?? "",
                    LabelsArg(o, "covers")))
                .ToList();

    // Свидетельства: [{criterionId, how, result}]; null — ключа нет, не менять
    private static List<AcceptanceEvidence>? EvidenceArg(JsonObject arguments) =>
        arguments["evidence"] is not JsonArray arr ? null
            : arr.OfType<JsonObject>()
                .Select(o => new AcceptanceEvidence(
                    OptionalArg(o, "criterionId") ?? "", OptionalArg(o, "how") ?? "", OptionalArg(o, "result") ?? ""))
                .ToList();

    // Исход дефекта: единственное допустимое значение — closedWithoutCheck. Прочее отбрасываем
    // как «не передано» (парсер stdio-ветки делает то же). Применение к kind=Task игнорируется
    // выше — Outcome по инварианту только у Defect (DefectRules, проверка Д-3).
    private static DefectOutcome? OutcomeArg(JsonObject arguments) =>
        ParseEnum<DefectOutcome>(arguments, "outcome");

    // --- Схемы инструментов: копия mcp/tasks-server/index.js (источник контракта — здесь,
    // index.js заморожен; сторож парности — TasksToolsetParityTests). Описания зависят от
    // контекста чата (CONTEXT_NOTE) — как у stdio-ветки, проект чата в рамках сессии постоянен.
    // internal для сторожа: обе ветки живые (рубильник Mcp:HttpTransport), правка обязана
    // ехать парой ---

    // Lazy, а не прямые инициализаторы: общие JsonObject-поля схем объявлены ниже списков,
    // и прямой инициализатор прочитал бы их null (порядок статической инициализации)
    private static readonly System.Lazy<IReadOnlyList<McpToolSchema>> _projectChat =
        new(() => [.. Schemas(inProject: true)]);
    private static readonly System.Lazy<IReadOnlyList<McpToolSchema>> _personal =
        new(() => [.. Schemas(inProject: false)]);

    internal static IReadOnlyList<McpToolSchema> ProjectChatTools => _projectChat.Value;
    internal static IReadOnlyList<McpToolSchema> PersonalTools => _personal.Value;

    private static IEnumerable<McpToolSchema> Schemas(bool inProject)
    {
        var context = inProject
            ? "Контекст — текущий проект."
            : "Контекст — личные задачи пользователя (вне проектов).";

        yield return Tool("tasks_list_projects",
            "Проекты, чьи задачи доступны в этом ходу: id, имя, readOnly. По ним выбирай projectId.",
            new JsonObject { ["type"] = "object", ["properties"] = new JsonObject() });

        yield return Tool("tasks_list",
            $"Список задач. {context} По умолчанию открытые + закрытые за последние дни (doneDays).",
            new JsonObject
            {
                ["type"] = "object",
                ["properties"] = new JsonObject
                {
                    ["status"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["enum"] = new JsonArray { "todo", "inProgress", "done" },
                    },
                    ["priority"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["enum"] = new JsonArray { "urgent", "high", "medium", "low" },
                    },
                    ["assignee"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["enum"] = new JsonArray { "me", "claude" },
                    },
                    ["from"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Срок от, YYYY-MM-DD",
                    },
                    ["to"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Срок до, YYYY-MM-DD",
                    },
                    ["doneDays"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = $"Закрытые за N дней (0 — без; all — все), по умолчанию {DefaultDoneDays}; не при status/featureId/from/to. Потолок {ListLimit}, при обрезке первым элементом note",
                    },
                    ["scope"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["enum"] = new JsonArray { "context", "all" },
                        ["description"] = "all — все задачи пользователя",
                    },
                    ["projectId"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Проект, переопределяет scope",
                    },
                    ["featureId"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Эпик фичи: задачи фичи и сам эпик (doneDays не действует)",
                    },
                },
            });

        yield return Tool("tasks_search",
            "Поиск по названию, описанию и меткам среди всех задач пользователя.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "query" },
                ["properties"] = new JsonObject
                {
                    ["query"] = new JsonObject { ["type"] = "string" },
                },
            });

        yield return Tool("tasks_get",
            "Карточка задачи по id (без пустых и служебных полей; full=true — все).",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "id" },
                ["properties"] = new JsonObject
                {
                    ["id"] = new JsonObject { ["type"] = "string" },
                    ["full"] = new JsonObject { ["type"] = "boolean" },
                },
            });

        yield return Tool("tasks_create",
            $"Создать задачу. {context}",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "title" },
                ["properties"] = new JsonObject
                {
                    ["title"] = new JsonObject { ["type"] = "string" },
                    ["description"] = new JsonObject { ["type"] = "string" },
                    ["priority"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["enum"] = new JsonArray { "urgent", "high", "medium", "low" },
                        ["description"] = "По умолчанию medium",
                    },
                    ["dueDate"] = new JsonObject { ["type"] = "string", ["description"] = "YYYY-MM-DD" },
                    ["dueTime"] = new JsonObject { ["type"] = "string", ["description"] = "HH:MM" },
                    ["reminderMinutes"] = ReminderMinutesSchema(),
                    ["recurrence"] = RecurrenceSchema(),
                    ["assignee"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["enum"] = new JsonArray { "me", "claude" },
                    },
                    ["personaId"] = PersonaIdSchema(),
                    ["modelTier"] = ModelTierSchema(),
                    ["worktreePath"] = WorktreePathSchema(),
                    ["worktreeBranch"] = WorktreeBranchSchema(),
                    ["subtasks"] = new JsonObject
                    {
                        ["type"] = "array",
                        ["items"] = new JsonObject { ["type"] = "string" },
                    },
                    ["labels"] = new JsonObject
                    {
                        ["type"] = "array",
                        ["items"] = new JsonObject { ["type"] = "string" },
                    },
                    ["columnId"] = ColumnIdSchema(),
                    ["executionExpiresAfterMinutes"] = ExecutionTtlSchema(),
                    ["kind"] = NoDesc(KindSchema()),
                    ["repro"] = ReproSchema(),
                    ["featureId"] = FeatureIdSchema(),
                    ["role"] = RoleSchema(),
                    ["stepRef"] = NoDesc(StepRefSchema()),
                    ["lane"] = NoDesc(LaneSchema()),
                    ["stageId"] = StageIdSchema(),
                    ["reviewOf"] = ReviewOfSchema(),
                    ["acceptance"] = AcceptanceSchema(),
                    ["planSteps"] = PlanStepsSchema(),
                    ["projectId"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Проект, если не текущий (tasks_list_projects)",
                    },
                },
            });

        yield return Tool("tasks_update",
            "Обновить задачу: поля как при создании, только изменяемые. Очистка значений и сброс повторения — см. инструкции сервера tasks.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "id" },
                ["properties"] = new JsonObject
                {
                    ["id"] = new JsonObject { ["type"] = "string" },
                    ["title"] = new JsonObject { ["type"] = "string" },
                    ["description"] = new JsonObject { ["type"] = "string" },
                    ["status"] = new JsonObject
                    {
                        ["type"] = "string", ["enum"] = new JsonArray { "todo", "inProgress", "done" },
                    },
                    ["priority"] = new JsonObject
                    {
                        ["type"] = "string", ["enum"] = new JsonArray { "urgent", "high", "medium", "low" },
                    },
                    ["dueDate"] = new JsonObject
                    {
                        ["type"] = "string", ["description"] = "\"\" — убрать",
                    },
                    ["dueTime"] = new JsonObject
                    {
                        ["type"] = "string", ["description"] = "\"\" — убрать",
                    },
                    ["reminderMinutes"] = NoDesc(ReminderMinutesSchema()),
                    ["recurrence"] = NoDesc(RecurrenceSchema()),
                    // S2b-2b: значением может быть username участника проекта задачи — фиксированного
                    // enum здесь быть не может (списка username'ов в схеме нет); «me»/«claude» — прежние.
                    // Описание короткое: tasks_update стоит у лимита суммы описаний параметров (1950,
                    // McpToolsetStabilityTests); правила круга и отказы агент получает текстом отказа.
                    // Парность со stdio-веткой держит TasksToolsetParityTests (index.js правится парой)
                    ["assignee"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "me, claude или username участника",
                    },
                    ["personaId"] = PersonaIdSchema(),
                    ["modelTier"] = NoDesc(ModelTierSchema()),
                    ["worktreePath"] = NoDesc(WorktreePathSchema()),
                    ["worktreeBranch"] = NoDesc(WorktreeBranchSchema()),
                    ["resultMarkdown"] = ResultMarkdownSchema(),
                    ["linkedFiles"] = NoDesc(LinkedFilesSchema()),
                    ["labels"] = new JsonObject
                    {
                        ["type"] = "array",
                        ["items"] = new JsonObject { ["type"] = "string" },
                    },
                    ["columnId"] = NoDesc(ColumnIdSchema()),
                    ["executionExpiresAfterMinutes"] = NoDesc(ExecutionTtlSchema()),
                    ["kind"] = NoDesc(KindSchema()),
                    ["repro"] = NoDesc(ReproSchema()),
                    ["featureId"] = NoDesc(FeatureIdSchema()),
                    ["role"] = NoDesc(RoleSchema()),
                    ["stepRef"] = NoDesc(StepRefSchema()),
                    ["lane"] = NoDesc(LaneSchema()),
                    ["reviewOf"] = NoDesc(ReviewOfSchema()),
                    ["acceptance"] = AcceptanceSchema(),
                    ["evidence"] = EvidenceSchema(),
                    ["planSteps"] = PlanStepsSchema(),
                    ["featureNote"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Голос фичи (эпик): ≤600, \"\" — снять с оценкой; пиши в каждом ходе с featureEstimate",
                    },
                    ["featureEstimate"] = FeatureEstimateSchema(),
                    ["awaitingHuman"] = new JsonObject
                    {
                        ["type"] = "object",
                        ["description"] = "Ждёт человека: {ask ≤120}; null — снять",
                    },
                    ["verification"] = VerificationSchema(),
                    ["outcome"] = NoDesc(OutcomeSchema()),
                    ["projectId"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "В другой проект; \"\" — личная",
                    },
                },
            });

        yield return Tool("tasks_board_columns",
            inProject
                ? "Колонки доски проекта: id, name, category. Для columnId."
                : "Колонки доски (личные — дефолтные): id, name, category. Для columnId.",
            new JsonObject { ["type"] = "object", ["properties"] = new JsonObject() });

        yield return Tool("tasks_complete",
            "Закрыть задачу (status → done) с итогом. Дефект — verification или outcome. Шаг с деревом: сначала `pregate`. Исполнителя запускает tasks_run_executor.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "id" },
                ["properties"] = new JsonObject
                {
                    ["id"] = new JsonObject { ["type"] = "string" },
                    ["resultMarkdown"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Markdown",
                    },
                    ["linkedFiles"] = new JsonObject
                    {
                        ["type"] = "array",
                        ["items"] = new JsonObject { ["type"] = "string" },
                        ["description"] = "Файлы от корня проекта",
                    },
                    ["evidence"] = EvidenceSchema(),
                    ["verification"] = VerificationSchema(),
                    ["outcome"] = OutcomeSchema(),
                },
            });

        yield return Tool("tasks_delete",
            "Удалить задачу безвозвратно.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "id" },
                ["properties"] = new JsonObject
                {
                    ["id"] = new JsonObject { ["type"] = "string" },
                },
            });

        yield return Tool("tasks_add_subtask",
            "Добавить подзадачу к задаче.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "taskId", "title" },
                ["properties"] = new JsonObject
                {
                    ["taskId"] = new JsonObject { ["type"] = "string" },
                    ["title"] = new JsonObject { ["type"] = "string" },
                },
            });

        yield return Tool("tasks_toggle_subtask",
            "Отметить подзадачу выполненной или снять отметку; по id или точному названию.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "taskId", "isDone" },
                ["properties"] = new JsonObject
                {
                    ["taskId"] = new JsonObject { ["type"] = "string" },
                    ["subtaskId"] = new JsonObject { ["type"] = "string" },
                    ["subtaskTitle"] = new JsonObject
                    {
                        ["type"] = "string", ["description"] = "Точное название, если id неизвестен",
                    },
                    ["isDone"] = new JsonObject
                    {
                        ["type"] = "boolean",
                    },
                },
            });

        yield return Tool("tasks_find_duplicate",
            "Дублирует ли новая задача существующую: {duplicateId, reason} или duplicateId=null. Полезно перед tasks_create.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "title" },
                ["properties"] = new JsonObject
                {
                    ["title"] = new JsonObject { ["type"] = "string" },
                    ["description"] = new JsonObject { ["type"] = "string" },
                },
            });

        yield return Tool("tasks_run_executor",
            "Запустить исполнителя задачи: отдельная сессия в фоне, сама ведёт статус. Не закрывает задачу — для done есть tasks_complete.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "taskId" },
                ["properties"] = new JsonObject
                {
                    ["taskId"] = new JsonObject { ["type"] = "string" },
                },
            });

        // Старт фичи (разрез «Персоны заводят фичи сами» §1): projectId, title 1–200, ровно один
        // бриф (текст 1–50000 или заметка), пожелание маршрута ≤2000. Аргументов persona/model/
        // workflow/confirm/autoStart/merge/deploy НЕТ: ими метод не управляется; пришли — отказ
        // на вызове (ForbiddenArg). Эпик регистрирует сервер от лица руководителя проекта —
        // не LLM, поэтому second-create невозможен (разрез §0).
        yield return Tool("tasks_start_feature",
            "Запуск фичи: сервер сам создаёт чат руководителя проекта, регистрирует эпик и доставляет инициатор. Успех — started с chatId/epicId, id руководителя чата и исходом доставки; повтор с тем же брифом возвращает те же ID.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "projectId", "title" },
                ["properties"] = new JsonObject
                {
                    ["projectId"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Целевой проект",
                    },
                    ["title"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Название фичи, 1–200",
                    },
                    ["briefText"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Текст брифа, 1–50000; ровно один из briefText/briefNoteId",
                    },
                    ["briefNoteId"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Заметка-бриф (notes_search/notes_read); ровно один из briefText/briefNoteId",
                    },
                    ["preferredRoute"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Пожелание маршрута, ≤2000; пожелание, не решение маршрута",
                    },
                },
            });

        // Агентская смена маршрута (M4, разрез 6fa30f10 §3): единственная агентская дверь к
        // маршруту. Покрытие мандатом и запрет §4 решает сервер; модель получает applied/requested/отказ
        yield return Tool("tasks_change_route",
            "Смена маршрута фичи агентом: по активному мандату человека применяет сразу, без мандата — подаёт заявку владельцу. Отказ — текстом, без записи.",
            new JsonObject
            {
                ["type"] = "object",
                ["required"] = new JsonArray { "featureId", "reason" },
                ["properties"] = new JsonObject
                {
                    ["featureId"] = new JsonObject { ["type"] = "string", ["description"] = "Эпик фичи" },
                    ["templateId"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Целевой шаблон; не задан — текущий (тогда разрешены только пропуски)",
                    },
                    ["skipped"] = new JsonObject
                    {
                        ["type"] = "array",
                        ["items"] = new JsonObject { ["type"] = "string" },
                        ["description"] = "Id снимаемых optional-этапов; не задан — прежние пропуски",
                    },
                    ["reason"] = new JsonObject
                    {
                        ["type"] = "string",
                        ["description"] = "Причина смены, 1..500 символов",
                    },
                },
            });
    }

    // Описание параметра, дословно повторяющее tasks_create, в tasks_update не дублируем (вес стартового запроса)
    private static JsonObject NoDesc(JsonObject schema)
    {
        schema.Remove("description");
        return schema;
    }

    private static JsonObject ReminderMinutesSchema() => new()
    {
        ["type"] = "integer",
        ["description"] = "За N мин до срока (0 — в срок); нужен dueDate",
    };

    private static JsonObject RecurrenceSchema() => new()
    {
        ["type"] = "object",
        ["description"] = "Повтор, нужен dueDate: {type: none|daily|weekly|monthly|yearly, interval ≥1, weekdays: ISO 1=Пн…7=Вс (weekly), until: YYYY-MM-DD}",
    };

    private static JsonObject PersonaIdSchema() => new()
    {
        ["type"] = "string",
        ["description"] = "Персона-исполнитель (assignee выставится сам); \"\" — снять",
    };

    private static JsonObject ModelTierSchema() => new()
    {
        ["type"] = "string",
        ["enum"] = new JsonArray { "strong", "medium", "weak" },
        ["description"] = "Уровень модели; сомневаешься — не указывай",
    };

    private static JsonObject WorktreePathSchema() => new()
    {
        ["type"] = "string",
        ["description"] = "Абс. путь worktree; \"\" — убрать",
    };

    private static JsonObject WorktreeBranchSchema() => new()
    {
        ["type"] = "string",
        ["description"] = "Ветка worktree; пусто — из дерева",
    };

    private static JsonObject ExecutionTtlSchema() => new()
    {
        ["type"] = "integer",
        ["description"] = "TTL чата исполнения, мин",
    };

    private static JsonObject ResultMarkdownSchema() => new()
    {
        ["type"] = "string",
        ["description"] = "Итог (markdown), заменяет; \"\" — очистить",
    };

    private static JsonObject LinkedFilesSchema() => new()
    {
        ["type"] = "array",
        ["items"] = new JsonObject { ["type"] = "string" },
        ["description"] = "Файлы от корня проекта, заменяют целиком",
    };

    private static JsonObject ColumnIdSchema() => new()
    {
        ["type"] = "string",
        ["description"] = "Колонка (tasks_board_columns); статус — по её категории",
    };

    // Вид карточки: task — обычная, defect — дефект (правила DefectRules).
    private static JsonObject KindSchema() => new()
    {
        ["type"] = "string",
        ["enum"] = new JsonArray { "task", "defect" },
        ["description"] = "Задача или дефект",
    };

    // Шаги воспроизведения дефекта. steps обязателен у дефекта, expected/actual — пояснения
    // наблюдателя, опциональны. Передаётся ЦЕЛИКОМ: частичное обновление стирает прежние поля.
    private static JsonObject ReproSchema() => new()
    {
        ["type"] = "object",
        ["description"] = "Репро дефекта целиком: {steps (обязательны у дефекта), expected, actual}",
    };

    // Подтверждение проверки дефекта. Автора (человек/персона) и отметку времени бэкенд ставит
    // сам по сессии вызова; MCP передаёт комментарий проверяющего и вердикт (исход витка).
    private static JsonObject VerificationSchema() => new()
    {
        ["type"] = "object",
        ["description"] = "Вердикт: исполнитель своего step/rework не снимает; withdrawn агента — только с notes; returnReason — при returned (other — с текстом в notes); этап поиска (флаг NoVerdict маршрута) закрывается без вердикта-суждения: присланные accepted/accepted_with_remarks/returned отклоняются до записи, withdrawn разрешён",
        ["properties"] = new JsonObject
        {
            ["notes"] = new JsonObject { ["type"] = "string" },
            ["verdict"] = new JsonObject
            {
                ["type"] = "string",
                ["enum"] = StringArray(TaskVerdicts.All),
            },
            ["returnReason"] = new JsonObject
            {
                ["type"] = "string",
                ["enum"] = StringArray(TaskReturnReasons.All),
            },
        },
    };

    // Критерии приёмки. Описание парное ACCEPTANCE_SCHEMA в mcp/tasks-server/index.js
    private static JsonObject AcceptanceSchema() => new()
    {
        ["type"] = "array",
        ["description"] = "Критерии приёмки {id?, text, covers?}: заменяют список целиком; исполнитель их не меняет; пустой id — c1, c2…",
        ["items"] = new JsonObject
        {
            ["type"] = "object",
            ["required"] = new JsonArray { "text" },
            ["properties"] = new JsonObject
            {
                // Трассировка «требование → критерий» (разрез «требования фичи и сходимость» §1,
                // шаг 2B): только внутри фичи, неизвестный R отклоняется TaskManager.ValidateCovers
                // (отказ 400 до записи). Вложенные описания в сумму лимита стека не входят —
                // верхнее описание acceptance стоит у лимита (McpToolsetStabilityTests).
                ["covers"] = new JsonObject
                {
                    ["type"] = "array",
                    ["items"] = new JsonObject { ["type"] = "string" },
                    ["description"] = "id требований фичи (R1…Rn из Acceptance эпика), которые закрывает критерий; только внутри фичи",
                },
            },
        },
    };

    // Свидетельства по критериям приёмки. Описание парное EVIDENCE_SCHEMA в mcp/tasks-server/index.js
    private static JsonObject EvidenceSchema() => new()
    {
        ["type"] = "array",
        ["description"] = "Свидетельства {criterionId, how, result}: добавляются; закрытие требует свидетельство на каждый критерий",
        ["items"] = new JsonObject
        {
            ["type"] = "object",
            ["required"] = new JsonArray { "criterionId", "how", "result" },
        },
    };

    // Исход дефекта: closedWithoutCheck — внутренний путь закрытия без отдельной проверки.
    // У обычной задачи поле игнорируется (Outcome — только у Defect, см. DefectRules).
    private static JsonObject OutcomeSchema() => new()
    {
        ["type"] = "string",
        ["enum"] = new JsonArray { "closedWithoutCheck" },
        ["description"] = "Закрытие дефекта или эпика фичи без проверки (kind=defect или role=feature)",
    };

    // --- Разметка фичи (режим «Исполнение фичи»). Описания по одной строке: общий лимит на
    // tool-level description ≤ 1950 символов (стек MCP режет длинные), значения — enum'ы. ---

    // JsonArray из списка строк: JsonNode имеет неявный оператор из string, поэтому Add(string)
    // кладет JsonValue. Общий для role/verdict — не плодим одноразовые инициализаторы.
    private static JsonArray StringArray(IReadOnlyList<string> values)
    {
        var arr = new JsonArray();
        foreach (var v in values) arr.Add(v);
        return arr;
    }

    private static JsonObject FeatureIdSchema() => new()
    {
        ["type"] = "string",
        ["description"] = "Эпик фичи; без роли — частичный мерж",
    };

    private static JsonObject StageIdSchema() => new()
    {
        ["type"] = "string",
        ["description"] = "Этап маршрута, если роль и линия его не выбирают (только при создании)",
    };

    private static JsonObject RoleSchema() => new()
    {
        ["type"] = "string",
        ["enum"] = StringArray(TaskRoles.All),
        ["description"] = "Роль в фиче; design — задача дизайнера, merge — после принятого финала",
    };

    private static JsonObject StepRefSchema() => new()
    {
        ["type"] = "string",
        ["description"] = "Код шага плана (step/rework)",
    };

    private static JsonObject LaneSchema() => new()
    {
        ["type"] = "string",
        ["description"] = "Линия бэк/фронт (step/rework)",
    };

    private static JsonObject ReviewOfSchema() => new()
    {
        ["type"] = "array",
        ["items"] = new JsonObject { ["type"] = "string" },
        ["description"] = "Id оцениваемых задач (review/qa/final); у rework — обязательно review/qa/final той же фичи",
    };

    // Структурный список шагов плана (честный прогресс фичи): массив {stepRef, title, lane}.
    // Допустим только у role=plan; stepRef непуст и уникален, лимиты — в TaskManager.
    private static JsonObject FeatureEstimateSchema() => new()
    {
        ["type"] = "object",
        ["description"] = "Срок и «что дальше» с featureNote, в каждом ходе: {remaining ≤8×≤40 симв., первая — «дальше»; etaMinutes ≥1; why ≤160, при расхождении; expectedSteps 1..500 — итог шагов, сдвиг сверх порога только с why}",
        ["properties"] = new JsonObject
        {
            ["remaining"] = new JsonObject { ["type"] = "array", ["items"] = new JsonObject { ["type"] = "string" } },
            ["etaMinutes"] = new JsonObject { ["type"] = "integer" },
            ["why"] = new JsonObject { ["type"] = "string" },
            ["expectedSteps"] = new JsonObject { ["type"] = "integer" },
        },
    };

    private static JsonObject PlanStepsSchema() => new()
    {
        ["type"] = "array",
        ["items"] = new JsonObject
        {
            ["type"] = "object",
            ["properties"] = new JsonObject
            {
                ["stepRef"] = new JsonObject { ["type"] = "string" },
                ["title"] = new JsonObject { ["type"] = "string" },
                ["lane"] = new JsonObject { ["type"] = "string" },
                ["kind"] = new JsonObject
                {
                    ["type"] = "string",
                    ["enum"] = new JsonArray("step", "review", "qa", "final"),
                },
                // Трассировка шага (разрез «требования фичи и сходимость» §1, шаг 2B): id
                // требований эпика, которые step закрывает. Сверка с эпиком — PlanStepLinksDenied
                // на двери (неизвестный R — отказ 400 до записи).
                ["acceptance"] = new JsonObject
                {
                    ["type"] = "array",
                    ["items"] = new JsonObject { ["type"] = "string" },
                    ["description"] = "id требований фичи (R1…Rn из Acceptance эпика), которые step закрывает; только внутри фичи",
                },
            },
        },
        // Инструкция (минор 7, паритет со stdio-веткой mcp/tasks-server/index.js): планировщик
        // заполняет planSteps, а доработка (role=rework) обязана ссылаться на review/qa/final.
        ["description"] = "Шаги плана (role=plan): stepRef уникален; kind step (по умолчанию, в знаменателе) | review/qa/final (не шаг); acceptance — id требований эпика (R1…Rn), которые step закрывает. rework обязан ссылаться на review/qa/final через reviewOf, иначе 400",
    };

    private static McpToolSchema Tool(string name, string description, JsonObject schema) =>
        new(name, description, schema);

    // S2 (фикс-волна): гасим блокер ТОЛЬКО если caller (сессия-вызыватель) совпадает с
    // sourceSessionId (чат, в котором задача создана = чат-штаба). Из чата исполнителя
    // правка задачи карточку штаба не гасит — приписала бы координатору несуществующее
    // решение («штаб переписал задачу», когда сам штаб ничего не делал). Чистая функция —
    // отдельная от fire-and-forget обработки, чтобы тест проводки сигнала (S3) мог
    // проверить правило caller/source без поднятия TasksToolset с девятью зависимостями.
    internal static bool ShouldExtinguishBlocker(TaskItem task, string? callerSessionId) =>
        task is not null
            && !string.IsNullOrEmpty(callerSessionId)
            && !string.IsNullOrEmpty(task.SourceSessionId)
            && callerSessionId == task.SourceSessionId;

    // Волна 1 team-blocker-honest: погасить блокер-карточку штаба по задаче, если она висит.
    // Побочный эффект — fire-and-forget: ошибки в журнал, основной вызов не валится.
    // Чаще всего SourceSessionId — чат исполнителя; его parent и есть чат-штаба. Если сама
    // SourceSessionId в режиме — она и есть штаб (задача создана из штаба). Иначе —
    // обычная задача вне режима, блокера не висит, выходим.
    // S2 (фикс-волна): callerSessionId — сессия-вызыватель (хвост-маршрут MCP). Карточка
    // гасится только если вызывающая сессия совпадает с SourceSessionId задачи — иначе
    // tasks_update из чата исполнителя гасил бы карточку человека текстом «штаб
    // переписал задачу», а реального действия штаба не было.
    // internal: тесты S2 проверяют правило через ShouldExtinguishBlocker (выше),
    // а не через этот метод — TasksToolset собирается из девяти DI-зависимостей,
    // которые в тесте гонять нерационально.
    internal void FireResolveBlockerByTask(TaskItem task, string callerSessionId, string reason)
    {
        if (task is null) return;
        if (!ShouldExtinguishBlocker(task, callerSessionId)) return;
        var sourceSessionId = task.SourceSessionId!;
        var src = sessions.GetById(sourceSessionId);
        if (src is null) return;
        string? stabId = src.TeamImplement != null ? sourceSessionId : SessionTaskLinks.ParentSessionId(src, new TaskLookupAdapter(tasks));
        if (stabId is null) return;
        var taskId = task.Id;
        _ = Task.Run(async () =>
        {
            try { await sessions.TryResolveBlockerByFactAsync(stabId, taskId, reason); }
            catch { /* побочный эффект — не валим основной вызов */ }
        });
    }
}
