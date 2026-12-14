using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Шаблоны процесса фичи (разрез docs/research/ai-fabrika-workflow-cut-2026-11.md §6 И8) поверх
// WorkflowTemplateStore (B1c). Область определяется наличием projectId: параметра нет —
// глобальная (читает любой авторизованный, пишет только admin), параметр есть — проектная
// (читает имеющий доступ к проекту, пишет только владелец — временно, по решению вопроса 3:
// участники общих проектов не пишут). Ключ шаблона — (scope, projectId, id); id для PUT/DELETE —
// из маршрута, id тела игнорируется.
//
// Версия для 409 — отдельный аргумент expectedVersion, НЕ поле шаблона (план 2efc74a5):
// Version из тела стор игнорирует всегда. PUT требует expectedVersion в теле (версию редактор
// получил из GET {id}); без неё — 400 и стор не вызывается: клиент без версии не должен
// затирать чужую правку. POST передаёт expectedVersion: 0 — существующий id даёт 409, а не
// тихую перезапись. Отказы стора раскладываются по Kind: Validation→400 (со списком Errors),
// Conflict→409, NotFound→404, Forbidden→403.
// Группа матрицы — Platform (сторож G1): содержимое живёт в data/workflow-templates.json
// (WorkflowTemplateStore), к файлам проекта на сервере не обращаемся — вход работает у любого
// проекта, включая локальный. Права это не отменяет: чтение проектной области — ProjectRight.Read,
// запись — Configure (И8), их по-прежнему проверяет IProjectAccess в теле (DenyProjectRead /
// DenyWrite); глобальная область — только admin, группа к ней не применяется (без projectId).
[ProjectCapability(ProjectCapabilityArea.Platform)]
[ApiController]
[Authorize]
[Route("api/workflow-templates")]
public class WorkflowTemplatesController(
    WorkflowTemplateStore templates,
    // Для usageCount. Зависимость обязательна (R-B08): опциональный TaskManager давал
    // молчаливый ноль в списке, когда регистрации нет, — человек верил неверным данным.
    // Теперь отсутствие регистрации — сбой DI при активации контроллера, а не врание в ответ.
    TaskManager tasks,
    // Фактическое значение тумблера Tasks:ReportHints:Enabled для ответа предпросмотра
    // (контракт v1 §5): deliveryEnabled — состояние тумблера в конфиге, а не обход.
    IConfiguration configuration,
    // Явный резолв доступа к проекту — та же точка, что у ProjectTasksController (сверяем не
    // OwnerId инлайном); null — fail-closed (проект недоступен)
    IProjectAccess? access = null) : ControllerBase
{
    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;
    private bool IsAdmin => User.IsInRole("admin");

    // Тело POST/PUT: поля шаблона плюс expectedVersion (обязателен для PUT). Version из тела
    // не несёт смысла — её ставит стор (контракт B1b).
    public class WorkflowTemplateUpsertRequest : WorkflowTemplate
    {
        public int? ExpectedVersion { get; set; }
    }

    // Список: глобальные; с ?projectId= — глобальные плюс проектные этого проекта.
    [HttpGet]
    public IActionResult List(string? projectId = null)
    {
        var (scope, pid) = ScopeOf(projectId);
        if (DenyProjectRead(pid) is { } denied) return denied;
        var entries = templates.List(pid);

        // Эпики, доступные вызывающему: свои плюс (при доступном проекте) проектные. Считаем
        // фичи с подтверждённым маршрутом по ключу (область, шаблон).
        var epics = new Dictionary<string, TaskItem>(StringComparer.Ordinal);
        foreach (var t in tasks.GetByOwner(UserId)) epics[t.Id] = t;
        if (pid is not null) foreach (var t in tasks.GetByProject(pid)) epics[t.Id] = t;
        var used = epics.Values
            .Where(t => t.Role == TaskRoles.Feature && t.Workflow is not null)
            .GroupBy(t => (t.Workflow!.TemplateId, Project: string.Equals(t.Workflow.Scope, "project", StringComparison.Ordinal)))
            .ToDictionary(g => g.Key, g => g.Count());

        var items = entries.Select(e =>
        {
            var t = e.Template;
            var original = t.BasedOn is { } b ? templates.Get(b.TemplateId, WorkflowTemplateScope.Global) : null;
            return new WorkflowTemplateListItem(
                e.Scope, e.ProjectId, t,
                WorkflowTemplateMeta.StageCount(t),
                WorkflowTemplateMeta.ParallelColumns(t),
                used.GetValueOrDefault((t.Id, e.Scope == WorkflowTemplateScope.Project)),
                t.BasedOn is { } r ? new WorkflowTemplateBasedOn(r.TemplateId, original?.Name ?? r.TemplateId, r.Version) : null,
                original?.Version,
                WorkflowTemplateMeta.DiffFromPreset(t));
        }).ToList();
        return Ok(items);
    }

    // Элемент списка: прежние поля (scope/projectId/template) плюс мета для списка и тулбара.
    public sealed record WorkflowTemplateBasedOn(string TemplateId, string Name, int Version);

    public sealed record WorkflowTemplateListItem(
        WorkflowTemplateScope Scope, string? ProjectId, WorkflowTemplate Template,
        int StageCount, int ParallelColumns, int UsageCount,
        WorkflowTemplateBasedOn? BasedOn, int? BasedOnLatestVersion, int? DiffFromPreset);

    // Карточка одного шаблона: без projectId — глобальный, с ним — проектный.
    [HttpGet("{id}")]
    public IActionResult Get(string id, string? projectId = null)
    {
        var (scope, pid) = ScopeOf(projectId);
        if (DenyProjectRead(pid) is { } denied) return denied;
        return templates.Get(id, scope, pid) is { } template
            ? Ok(template)
            : NotFound(new { error = "Шаблон не найден." });
    }

    // Создание: без projectId — глобальный (admin), с ним — проектный (владелец).
    [HttpPost]
    public IActionResult Create([FromBody] WorkflowTemplateUpsertRequest? body, string? projectId = null)
    {
        var (scope, pid) = ScopeOf(projectId);
        if (DenyWrite(scope, pid) is { } denied) return denied;
        if (body is null) return BadRequest(new { error = "Шаблон не задан." });
        // Пустой id создающий ключ не даёт — генерируем здесь, стор ключует по нему.
        if (string.IsNullOrWhiteSpace(body.Id)) body.Id = Guid.NewGuid().ToString();
        try
        {
            // expectedVersion: 0 — «шаблона с таким id быть не должно»: существующий id → 409.
            return Ok(templates.Save(body, scope, pid, expectedVersion: 0));
        }
        catch (WorkflowTemplateException ex) { return FromStore(ex); }
    }

    // Правка по id из маршрута; expectedVersion обязателен (версия из последнего GET).
    [HttpPut("{id}")]
    public IActionResult Update(string id, [FromBody] WorkflowTemplateUpsertRequest? body, string? projectId = null)
    {
        var (scope, pid) = ScopeOf(projectId);
        if (DenyWrite(scope, pid) is { } denied) return denied;
        if (body is null) return BadRequest(new { error = "Шаблон не задан." });
        if (body.ExpectedVersion is null) return BadRequest(new { error = "expectedVersion обязателен." });
        body.Id = id; // ключ — маршрут, id тела игнорируется
        try
        {
            return Ok(templates.Save(body, scope, pid, expectedVersion: body.ExpectedVersion));
        }
        catch (WorkflowTemplateException ex) { return FromStore(ex); }
    }

    // Удаление по id из маршрута. Встроенный стор не отдаёт (Forbidden → 403): его можно
    // только сбросить к коду.
    [HttpDelete("{id}")]
    public IActionResult Delete(string id, string? projectId = null)
    {
        var (scope, pid) = ScopeOf(projectId);
        if (DenyWrite(scope, pid) is { } denied) return denied;
        try
        {
            templates.Delete(id, scope, pid);
            return NoContent();
        }
        catch (WorkflowTemplateException ex) { return FromStore(ex); }
    }

    // Сброс встроенного пресета к коду (содержимое из кода, Version+1) — только admin:
    // встроенные живут в глобальной области. id — id шаблона (builtin-*), ключ пресета
    // берётся из его BuiltInKey, а не из соглашения об имени id.
    [HttpPost("{id}/reset")]
    public IActionResult Reset(string id)
    {
        if (!IsAdmin)
            return StatusCode(StatusCodes.Status403Forbidden,
                new { error = "Сбрасывать встроенные шаблоны может только админ." });
        if (templates.Get(id, WorkflowTemplateScope.Global) is not { } template)
            return NotFound(new { error = "Шаблон не найден." });
        if (template.BuiltInKey is null)
            return BadRequest(new { error = "Сбросить к коду можно только встроенный шаблон." });
        try
        {
            return Ok(templates.ResetBuiltIn(template.BuiltInKey));
        }
        catch (WorkflowTemplateException ex) { return FromStore(ex); }
    }

    // Предпросмотр подсказки оркестратору (фича 446f75cc, контракт v1 §5): та же
    // OrchestratorReportHint.BuildWithSource на синтетической задаче — выбор текста,
    // бюджет и источник ровно как у доставки; обходится намеренно только включение
    // доставки (пример виден и при выключенном тумблере Tasks:ReportHints:Enabled).
    // НИЧЕГО не пишет и не будит (0 записей журнала, 0 задач, 0 ходов); права прежние:
    // чтение/предпросмотр — любой авторизованный ([Authorize] на классе), запись шаблонов
    // (POST/PUT/reset) не тронута.
    //
    // Валидация — та же, что у записи шаблона (WorkflowRules): общий текст длиннее 600 →
    // 400, непустое у merge → 400; словарь вариантов — ключи по таблице контракта §2 и
    // длина ≤ 600 (§4), не-строковое значение до ручки не доходит: [ApiController] отклоняет
    // разбор тела с 400. Невозможный пример (исход не допустим для роли или режима), merge
    // и goals вне 0–12 → 400 ДО сборки блока.
    public class ReportHintPreviewRequest
    {
        public string Role { get; set; } = "";
        public string? StageId { get; set; }
        public string? Title { get; set; }
        public string? Lane { get; set; }
        public string? OnReportPrompt { get; set; }
        // Пример исхода (старое поле; псевдоним Outcome, контракт v1 §5):
        // done | returned | accepted | search.
        public string? Sample { get; set; }
        // ── Контракт v1 §5: новые поля запроса; все, кроме role, необязательны ──
        // Режим поиска этапа review: true — единственный допустимый ключ исхода «search».
        public bool? NoVerdict { get; set; }
        // plan/design: результат показывается карточкой (по умолчанию true — нового хода
        // нет, ответ получает noTurnReason «result_card»).
        public bool? Show { get; set; }
        // Варианты текстов по исходам (словарь этапа шаблона).
        public Dictionary<string, string>? OnReportPromptsByOutcome { get; set; }
        // Исход примера: done | rework_done | search | accepted | accepted_with_remarks |
        // returned | no_verdict.
        public string? Outcome { get; set; }
        // Число синтетических целей проверки в примере (0–12, по умолчанию 0).
        public int? Goals { get; set; }
    }

    [HttpPost("report-hint-preview")]
    public IActionResult ReportHintPreview([FromBody] ReportHintPreviewRequest? body)
    {
        if (body is null) return BadRequest(new { error = "Параметры предпросмотра не заданы." });
        var role = body.Role?.Trim() ?? "";
        if (!WorkflowRules.StageRoles.Contains(role))
            return BadRequest(new
            {
                error = $"Неизвестная роль «{role}». Допустимы: {string.Join(", ", WorkflowRules.StageRoles)}.",
            });
        var onReportPrompt = string.IsNullOrWhiteSpace(body.OnReportPrompt) ? null : body.OnReportPrompt.Trim();
        // Те же правила, что у записи шаблона (WorkflowRules.Validate): у merge нет адресата
        // реакции, длина — жёсткий лимит WorkflowRules.OnReportPromptLimit.
        if (role == TaskRoles.Merge && onReportPrompt is not null)
            return BadRequest(new { error = "Текст «Оркестратору после доклада» не допустим у роли merge." });
        if (onReportPrompt?.Length > WorkflowRules.OnReportPromptLimit)
            return BadRequest(new { error = $"Текст «Оркестратору после доклада» длиннее {WorkflowRules.OnReportPromptLimit} символов" });

        // Словарь вариантов — те же проверки, что у записи шаблона (контракт v1 §4):
        // неизвестный ключ; ключ, не допустимый для роли или режима (в том числе любой
        // ключ у cut/design/plan/interview/merge); длина после trim > 600 — 400 до сборки.
        var byOutcome = body.OnReportPromptsByOutcome;
        if (byOutcome is { Count: > 0 })
        {
            var allowedKeys = WorkflowRules.ReportOutcomeKeys(role, body.NoVerdict == true);
            foreach (var (key, value) in byOutcome)
            {
                if (!WorkflowRules.AllOutcomeKeys.Contains(key))
                    return BadRequest(new { error = $"Неизвестный ключ исхода «{key}». Допустимы: {string.Join(", ", WorkflowRules.AllOutcomeKeys)}." });
                if (!allowedKeys.Contains(key))
                    return BadRequest(new { error = $"Ключ исхода «{key}» не допустим для роли «{role}» — допустимы: {(allowedKeys.Count == 0 ? "нет" : string.Join(", ", allowedKeys))}." });
                if (value?.Trim().Length > WorkflowRules.OnReportPromptLimit)
                    return BadRequest(new { error = $"Вариант текста исхода «{key}» длиннее {WorkflowRules.OnReportPromptLimit} символов" });
            }
        }

        // Цели проверки примера — 0–12 (контракт v1 §5).
        if (body.Goals is < 0 or > 12)
            return BadRequest(new { error = "Число целей проверки должно быть от 0 до 12." });

        // Исход примера. Outcome — новое поле; Sample — его псевдоним (контракт v1 §5).
        // Новый формат (outcome задан) — допустимость по таблице §2: step — done/rework_done;
        // review — search (NoVerdict=true) или ключи вердикта; qa/final — ключи вердикта;
        // cut/design/plan/interview — только done (нейтральный пример: у роли ключей нет,
        // исход у неё не вычисляется). Старый формат (только sample) — работает как прежде:
        // четыре примера, независимые от роли и режима.
        var outcome = body.Outcome?.Trim() ?? "";
        var sample = body.Sample?.Trim() ?? "";
        if (outcome.Length > 0)
        {
            if (!WorkflowRules.AllOutcomeKeys.Contains(outcome))
                return BadRequest(new { error = $"Неизвестный исход «{outcome}». Допустимы: {string.Join(", ", WorkflowRules.AllOutcomeKeys)}." });
            IReadOnlyList<string> allowedOutcomes =
                role is TaskRoles.Cut or TaskRoles.Design or TaskRoles.Plan or TaskRoles.Interview
                    ? [WorkflowRules.OutcomeDone]
                    : WorkflowRules.ReportOutcomeKeys(role, body.NoVerdict == true);
            if (!allowedOutcomes.Contains(outcome))
                return BadRequest(new { error = $"Исход «{outcome}» не допустим для роли «{role}»." });
        }
        else if (sample.Length > 0 && sample is not ("done" or "returned" or "accepted" or "search"))
            return BadRequest(new { error = "Неизвестный пример. Допустимы: done, returned, accepted, search." });
        var example = outcome.Length > 0 ? outcome : sample;

        var now = DateTime.UtcNow;
        var stageId = string.IsNullOrWhiteSpace(body.StageId) ? role : body.StageId.Trim();
        var lane = string.IsNullOrWhiteSpace(body.Lane) ? null : body.Lane.Trim();
        var title = string.IsNullOrWhiteSpace(body.Title) ? $"Этап предпросмотра {role}" : body.Title.Trim();
        // rework_done забирает этап step (StageRoleOf, TaskManager): задача примера — rework,
        // этап маршрута и слепок остаются step; у прочих исходов роль задачи — роль запроса.
        var taskRole = example == WorkflowRules.OutcomeReworkDone ? TaskRoles.Rework : role;
        var stageRole = taskRole == TaskRoles.Rework ? TaskRoles.Step : role;
        // Режим поиска — атрибут этапа review; у прочих ролей флаг не ставится (в слепок
        // и маршрут не кладётся). «false или не задан» — один режим (контракт v1 §2).
        var stageNoVerdict = role == TaskRoles.Review && body.NoVerdict == true;
        var isSearch = example == WorkflowRules.OutcomeSearch
            || (role == TaskRoles.Review && stageNoVerdict);

        // Синтетические эпик и маршрут: подсказка строится по ним ровно так же, как по боевым
        // (задача привязана к «эпику» по FeatureId, этап есть в маршруте — источник stage/base).
        var route = new FeatureWorkflow
        {
            TemplateId = "preview",
            Stages =
            [
                new RouteStage
                {
                    Id = stageId, Role = stageRole, Lane = lane, Title = title,
                    NoVerdict = stageNoVerdict ? true : null,
                },
            ],
        };
        var epic = new TaskItem { Id = "preview-epic", Role = TaskRoles.Feature, Title = "Фича предпросмотра", Workflow = route };
        var task = new TaskItem
        {
            Id = "preview-task",
            Title = title,
            Role = taskRole,
            FeatureId = epic.Id,
            Lane = lane,
            Status = TaskItemStatus.Done,
            Stage = new StageSnapshot
            {
                TemplateId = "preview",
                Role = stageRole,
                StageId = stageId,
                Lane = lane,
                OnReportPrompt = onReportPrompt,
                OnReportPromptsByOutcome = byOutcome,
                NoVerdict = stageNoVerdict ? true : null,
            },
            // Вердикт под исход (контракт v1 §2): ключи вердикта задают Verification задачи
            // примера; no_verdict и исходы без вердикта (done, rework_done, search) —
            // без Verification (правило сдающей задачи).
            Verification = example switch
            {
                WorkflowRules.OutcomeAccepted => new TaskVerification { VerifiedAt = now, Verdict = TaskVerdicts.Accepted },
                WorkflowRules.OutcomeAcceptedWithRemarks => new TaskVerification { VerifiedAt = now, Verdict = TaskVerdicts.AcceptedWithRemarks },
                WorkflowRules.OutcomeReturned => new TaskVerification { VerifiedAt = now, Verdict = TaskVerdicts.Returned },
                _ => null,
            },
        };

        // Синтетические цели проверки (контракт v1 §5): id — 32 знака, SHA — 40 (SHA —
        // только из Pregate.Sha, И3): строки целей попадают в факты как боевые, а счётчики
        // goalsShown/goalsTotal ответа их считают.
        List<TaskItem>? goalTargets = null;
        if (body.Goals is > 0)
        {
            goalTargets = new List<TaskItem>();
            for (var i = 0; i < body.Goals.Value; i++)
            {
                var goalId = Guid.NewGuid().ToString("N");
                goalTargets.Add(new TaskItem
                {
                    Id = goalId,
                    Title = $"Цель проверки {i + 1}",
                    Pregate = new PregateRecord(goalId + Guid.NewGuid().ToString("N")[..8], true, "", now),
                });
            }
        }

        // deliveryEnabled: true — предпросмотр работает и при выключенной доставке (единственная
        // точка, где тумблер обходится намеренно); deliveryEnabled ОТВЕТА — фактическое
        // значение Tasks:ReportHints:Enabled (контракт v1 §5).
        var hint = OrchestratorReportHint.BuildWithSource(task, epic, route, isSearch, now,
                deliveryEnabled: true, reviewTargets: goalTargets)
            // Синтетическая задача всегда привязана к «эпику», а доставка принудительно
            // включена — null здесь означает нарушение инварианта, а не сценарий пользователя.
            ?? throw new InvalidOperationException("Задача предпросмотра привязана к эпику — сборка подсказки вернула null.");
        // noTurnReason (контракт v1 §5): interview ведётся в основном чате — отдельного пути
        // доставки нет; plan/design при Show=on (дефолт) докладывают результат карточкой —
        // нового хода нет; Show=off — прежний путь доклада, ход есть. Прочие роли — null.
        var noTurnReason = role == TaskRoles.Interview ? "no_delivery_path"
            : (role is TaskRoles.Plan or TaskRoles.Design) && body.Show != false ? "result_card"
            : null;
        return Ok(new
        {
            text = hint.Text,
            outcome = hint.Outcome,
            source = hint.Source,
            deliveryEnabled = OrchestratorReportHint.IsDeliveryEnabled(configuration),
            truncated = hint.Truncated,
            goalsShown = hint.GoalsShown,
            goalsTotal = hint.GoalsTotal,
            noTurnReason,
        });
    }

    // Область по наличию projectId: нет — глобальная, есть — проектная.
    private static (WorkflowTemplateScope Scope, string? ProjectId) ScopeOf(string? projectId) =>
        string.IsNullOrWhiteSpace(projectId)
            ? (WorkflowTemplateScope.Global, null)
            : (WorkflowTemplateScope.Project, projectId.Trim());

    // Чтение проектных шаблонов — имеющему доступ к проекту (Read); посторонний — 404,
    // существование не раскрываем. Глобальные читает любой авторизованный.
    private IActionResult? DenyProjectRead(string? projectId)
    {
        if (projectId is null) return null;
        if (access?.Resolve(UserId, projectId, ProjectRight.Read) is not { } scope) return NotFound();
        HttpContext.SetRequestScope(scope);
        return null;
    }

    // Запись (И8): глобальная — только admin; проектная — только владелец (право Configure,
    // тот же источник, что у [ProjectScope(Right = Configure)]). Участник — 403 «только
    // владелец» (виден по Read — отказ различается правом, а не существом, та же грань, что у
    // ProjectScopeAttribute), посторонний — 404. Отказ — до любого вызова стора.
    private IActionResult? DenyWrite(WorkflowTemplateScope scope, string? projectId)
    {
        if (scope == WorkflowTemplateScope.Global)
            return IsAdmin
                ? null
                : StatusCode(StatusCodes.Status403Forbidden,
                    new { error = "Глобальные шаблоны пишет только админ." });
        if (access?.Resolve(UserId, projectId, ProjectRight.Configure) is { } ownerScope)
        {
            HttpContext.SetRequestScope(ownerScope);
            return null;
        }
        return access?.Resolve(UserId, projectId, ProjectRight.Read) is not null
            ? StatusCode(StatusCodes.Status403Forbidden,
                new { error = "Проектные шаблоны процесса пишет только владелец проекта.", code = ProjectScopeAttribute.ErrorCode })
            : NotFound();
    }

    // Отказ стора → HTTP по Kind (контракт B1c): Validation — 400 со списком ошибок
    // валидатора, дальше по списку контракта.
    private IActionResult FromStore(WorkflowTemplateException ex) => ex.Kind switch
    {
        WorkflowTemplateErrorKind.Validation => BadRequest(new { error = ex.Message, errors = ex.Errors }),
        WorkflowTemplateErrorKind.Conflict => Conflict(new { error = ex.Message }),
        WorkflowTemplateErrorKind.NotFound => NotFound(new { error = ex.Message }),
        _ => StatusCode(StatusCodes.Status403Forbidden, new { error = ex.Message }),
    };
}
