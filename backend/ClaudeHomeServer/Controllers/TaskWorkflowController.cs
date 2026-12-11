using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Controllers;

// B4b (разрезы docs/research/ai-fabrika-workflow-cut-2026-11.md §5 «Запуск»/«Подтверждение» и
// docs/research/ai-fabrika-workflow-2-cut-2026-11.md §1.2, §3 Г1): ручки подбора и подтверждения
// маршрута фичи.
//
// И7: epic.Workflow пишет только confirm — вызов TaskManager.ConfirmWorkflow вне вертикали Tasks
// здесь единственный; рекомендатель пишет только WorkflowProposal; TasksController PUT и MCP
// tasks_update поля не принимают (закрыто в B2).
// Г1: граф подтверждённого маршрута строит только WorkflowGraph.Resolve в этой ручке — от клиента
// граф не принимается: в теле есть только шаблон, область и id пропускаемых этапов.
//
// Ключ — эпик по id: чужой/несуществующий/не-эпик дают один 404 (существование чужой фичи не
// раскрываем, как у соседних ручек hold/note). Запись — через TaskManager, на экран — штатный
// task_changed по эпику. MCP-инструмента подтверждения нет: подтверждает только человек.
[ProjectCapability(ProjectCapabilityArea.Platform)]
[ApiController]
[Authorize]
[Route("api/tasks/{taskId}/workflow")]
[SubsystemUsage("tasks")]
public class TaskWorkflowController(
    TaskManager tasks, WorkflowRecommender recommender, WorkflowTemplateStore templates,
    ISessionBroadcaster broadcaster, SessionManager sessions, ProjectManager projects,
    // Явный резолв доступа к проекту эпика — та же точка, что у FeatureOwnerGate на двери правки;
    // null — fail-closed (проект недоступен)
    IProjectAccess? access = null,
    // Лог нужен фоновому конвейеру (RunAsync): его отказ не должен оставаться без объяснения
    ILogger<TaskWorkflowController>? log = null) : ControllerBase
{
    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;

    // Тело confirm: { templateId, scope, skipped, gates? }. Полей графа у клиента нет: Stages сервер
    // строит Resolve'ом по шаблону и пропускам (Г1), любые другие поля тела игнорируются. scope
    // принимается (его присылает экран), но пишется та область, где шаблон реально лежит в сторе
    // (И8: проектный шаблон — его проект), а не та, что прислал клиент.
    // gates (F-A2-back, ADR-045 §2): оверрайды Show/Approval диалога подтверждения —
    // { [stageId]: { show?, approval? } }. Без gates запрос и поведение прежние: старые клиенты
    // и путь «Обновить маршрут до vN» шлют тело без него.
    public record ConfirmRequest(string? TemplateId, string? Scope, List<string>? Skipped,
        Dictionary<string, StageGateOverride>? Gates = null);

    // POST /api/tasks/{id}/workflow/recommend — запуск подбора (место feature-workflow-recommend,
    // B4a) и ответ текущим предложением эпика. Предложения может не быть: сбой модели, мусор
    // ответа, уже подтверждённый маршрут (его устаревшее предложение в ответ не доезжает), пустой
    // каталог — обычное рабочее состояние (маршрут выбирает человек), поэтому 200 с proposal = null,
    // а не отказ.
    [HttpPost("recommend")]
    public async Task<IActionResult> Recommend(string taskId, CancellationToken ct)
    {
        if (EpicOfCaller(taskId) is not { } epic) return NotFound(new { error = "Фича не найдена" });

        // B3 (разрез 6c51a42a): при включённой оси владельца явный recommend — тот же awaitable
        // конвейер, что у дверей создания (подбор + авто-выбор с onlyIfUnconfirmed внутри
        // ConfirmWorkflow): ответ — proposal ИЛИ confirmed, а не только предложение. Сбой модели
        // даёт default-маршрут, а не 500: RunAsync сам не бросает. Повтор на подтверждённом
        // эпике не зовёт модель (RecommendWithReasonAsync читает маршрут) и не даёт второй
        // рассылки: quietWhenNothingWritten. Ключ — владелец записи, а не тот, кто нажал кнопку.
        if (tasks.WorkflowAutoConfirmEnabled(epic.OwnerId!))
        {
            var run = await EpicWorkflowRecommend.RunAsync(recommender, tasks, broadcaster, sessions, projects, log,
                taskId, epic.OwnerId!, epic.ProjectId, quietWhenNothingWritten: true);
            return Ok(WorkflowState(run, null));
        }

        // OFF — прежний proposal-only: авто-выбора этот явный вызов не делает (M3 остаётся у
        // фоновой точки создания). RecommendWithReasonAsync сам не бросает (кроме осознанной
        // отмены вызывающим): наружу идёт только отрезанное им по белым спискам предложение.
        var outcome = await recommender.RecommendWithReasonAsync(taskId, epic.OwnerId!, ct);

        // Ответ — то, что стало в эпике после вызова, а не объект, вернувший рекомендатель:
        // параллельный подбор мог записать в эпике своё предложение целым.
        var current = tasks.GetById(taskId);
        var body = WorkflowState(current, outcome.Reason);
        // И7: подтверждённый маршрут никогда не сопровождается «живым» предложением в ответе
        // (ConfirmWorkflow предложения не очищает) и о нём не вещаем.
        if (current?.Workflow is null && current?.WorkflowProposal is not null) await TaskBoardAsync(current);
        return Ok(body);
    }

    // GET /api/tasks/{id}/workflow — текущее состояние без запуска подбора (B03): предложение
    // (state none|proposed), подтверждённый маршрут с rationale предложения и предупреждение
    // «шаблон изменился» (templateUpdate).
    [HttpGet("")]
    public IActionResult Get(string taskId)
    {
        if (EpicOfCaller(taskId) is not { } epic) return NotFound(new { error = "Фича не найдена" });
        return Ok(WorkflowState(epic, null));
    }

    // POST /api/tasks/{id}/workflow/confirm — подтверждение маршрута человеком. Решает тело
    // запроса: WorkflowProposal не читается, подбор, пришедший во время подтверждения, маршрут
    // не меняет. Человек может прислать шаблон и пропуски, отличные от предложения.
    [HttpPost("confirm")]
    public async Task<IActionResult> Confirm(string taskId, [FromBody] ConfirmRequest? req)
    {
        if (EpicOfCaller(taskId) is not { } epic) return NotFound(new { error = "Фича не найдена" });

        var templateId = req?.TemplateId?.Trim() ?? "";
        if (templateId.Length == 0)
            return BadRequest(new { error = "Нужен templateId подтверждаемого шаблона" });

        // Каталог эпика: глобальные шаблоны плюс его проекта — тот же список, что отдаётся
        // recommendателю. Область пишется та, где шаблон лежит в сторе.
        var entry = templates.List(epic.ProjectId).FirstOrDefault(e => e.Template.Id == templateId);
        if (entry is null)
            return BadRequest(new { error = $"Шаблон «{templateId}» среди доступных этому проекту не найден." });

        // Белый список пропуска: снять можно только этап Presence=optional выбранного шаблона,
        // ключ — id этапа (у линейных шаблонов он равен роли). id несъёмного или чужого этапа —
        // 400: молча снять несъёмное или проигнорировать опечатку нельзя (тот же список, что у B4a).
        var optional = entry.Template.Stages
            .Where(s => s.Presence == WorkflowStagePresence.Optional)
            .Select(s => string.IsNullOrWhiteSpace(s.Id) ? s.Role : s.Id!)
            .ToHashSet(StringComparer.Ordinal);
        // B03: клиент skipped не прислал (null) и маршрут уже подтверждён — обновление версии берёт
        // прежние пропуски. Из них остаются те, что и в новой версии шаблона съёмные: этап, ставший
        // обязательным или исчезнувший, молча не снимаем и 400 на человеке не вешаем. Явный [] —
        // решение человека «ничего не снимать» и наследованием не подменяется.
        // req здесь точно не null: пустое тело не прошло проверку templateId выше
        var requested = req!.Skipped ?? (epic.Workflow is { } prev && prev.TemplateId == templateId
            ? prev.Skipped.Where(optional.Contains).ToList() : []);
        var skipped = requested.Select(s => string.IsNullOrWhiteSpace(s) ? "" : s.Trim())
            .Where(s => s.Length > 0).Distinct(StringComparer.Ordinal).ToList();
        if (skipped.FirstOrDefault(s => !optional.Contains(s)) is { } notSkippable)
            return BadRequest(new { error = $"Снять можно только этап с Presence=optional: «{notSkippable}» не снимается." });

        // Г1: единственная точка построения графа подтверждённого маршрута. Resolve возвращает НОВЫЙ
        // список этапов — оверрайды гейтов правят копии, шаблон в сторе не мутируется.
        var stages = WorkflowGraph.Resolve(entry.Template, skipped);

        // F-A2-back (ADR-045 §2): гейты человека (Show/Approval) меняются только в диалоге
        // подтверждения маршрута. С гейтами — оверрайды запроса: ApplyGates валидирует и правит
        // копии этапов. Без гейтов и тем же templateId — наследование прежних оверрайдов (так же,
        // как Skipped, B03): остаются только этапы, которые есть в новом маршруте и интерактивны;
        // пропавшие молча отбрасываются, без 400. Неподтверждённый эпик или другой шаблон —
        // оверрайдов нет, значения шаблона.
        var gates = req!.Gates;
        Dictionary<string, StageGateOverride>? appliedGates = null;
        if (gates is not null)
        {
            // Прямой путь (доработка F-A2-back): явный оверрайд запроса — прямо противоречивое
            // требование (в том числе частичный show:false на этапе с Approval=true шаблона)
            // отклоняется 400, маршрут не записывается.
            if (WorkflowGraph.ApplyGates(stages, gates, WorkflowGraph.GateApplyMode.Direct) is { } gateError)
                return BadRequest(new { error = gateError });
            appliedGates = gates.Count > 0 ? new Dictionary<string, StageGateOverride>(gates, StringComparer.Ordinal) : null;
        }
        else if (epic.Workflow is { } confirmed && confirmed.TemplateId == templateId && confirmed.Gates is { Count: > 0 })
        {
            var inherited = new Dictionary<string, StageGateOverride>(StringComparer.Ordinal);
            foreach (var (id, gate) in confirmed.Gates)
            {
                var stage = stages.FirstOrDefault(s => s.Id == id);
                if (stage is not null && WorkflowRules.GatesRoles.Contains(stage.Role))
                    inherited[id] = gate;
            }
            if (inherited.Count > 0)
            {
                // Путь наследования (доработка F-A2-back): оверрайд, унаследованный с
                // подтверждённого маршрута при обновлении шаблона, — итоговая пара выравнивается
                // (Show=true), ответ прежний — 200.
                if (WorkflowGraph.ApplyGates(stages, inherited, WorkflowGraph.GateApplyMode.Inherited) is { } gateError)
                    return BadRequest(new { error = gateError });
                appliedGates = inherited;
            }
        }

        var workflow = new FeatureWorkflow
        {
            TemplateId = entry.Template.Id,
            Scope = entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
            Stages = stages,
            Skipped = skipped,
            Gates = appliedGates,
            ConfirmedVersion = entry.Template.Version,
            ConfirmedAt = DateTime.UtcNow,
            ConfirmedByUser = true,
        };

        // И7: единственный путь записи epic.Workflow. B1 (разрез 6c51a42a §1): ручное подтверждение
        // всегда human — источник ставит TaskManager, клиент своего source не присылает.
        // F-A2-back: с гейтами — проверка «маршрут уже подтверждён» под замком (requireUnconfirmed):
        // автоподтверждение между чтением эпика выше и записью не должно затираться гейтами человека.
        var written = tasks.ConfirmWorkflow(taskId, workflow, false, WorkflowConfirmationSources.Human,
            gates is not null, out var alreadyConfirmed);
        if (written is null)
        {
            if (alreadyConfirmed)
                return Conflict(new { error = "route_gates_frozen",
                    message = "Маршрут уже подтверждён: показ и согласование этапов больше не меняются." });
            return NotFound(new { error = "Фича не найдена" });
        }
        await TaskBoardAsync(written);
        return Ok(new { workflow = written.Workflow, confirmed = ConfirmedDto(written), templateUpdate = (object?)null, updateAvailable = false });
    }

    public record KeepVersionRequest(int TemplateVersion);

    // POST /api/tasks/{id}/workflow/keep-version { templateVersion } — «Оставить v1» (B03): человек
    // отказался от обновления маршрута до версии templateVersion. Пишется confirmed.dismissedUpdateVersion;
    // предупреждение «шаблон изменился» не отдаётся, пока версия шаблона не вырастет выше. Маршрут
    // (граф, пропуски, ConfirmedVersion) не меняется. Версия должна быть новее подтверждённой и не новее
    // текущей версии шаблона в каталоге — иначе 400.
    [HttpPost("keep-version")]
    public async Task<IActionResult> KeepVersion(string taskId, [FromBody] KeepVersionRequest? req)
    {
        if (EpicOfCaller(taskId) is not { } epic) return NotFound(new { error = "Фича не найдена" });
        if (epic.Workflow is not { } wf) return Conflict(new { error = "Маршрут фичи ещё не подтверждён" });

        var version = req?.TemplateVersion ?? 0;
        var current = CurrentTemplateEntry(epic, wf)?.Template.Version;
        if (version <= wf.ConfirmedVersion || current is null || version > current)
            return BadRequest(new { error = "templateVersion должна быть новее подтверждённой и не новее текущей версии шаблона." });

        var written = tasks.KeepWorkflowVersion(taskId, version);
        if (written is null) return Conflict(new { error = "Маршрут фичи ещё не подтверждён" });
        await TaskBoardAsync(written);
        return Ok(new { workflow = written.Workflow, confirmed = ConfirmedDto(written), templateUpdate = TemplateUpdate(written), updateAvailable = TemplateUpdate(written) is not null });
    }

    // Тело ответа подбора и GET: предложение и подтверждённый маршрут. proposal — только у
    // неподтверждённого эпика (state proposed | none c reason), у подтверждённого — null.
    private object WorkflowState(TaskItem? epic, string? reason)
    {
        if (epic?.Workflow is not null)
            return new { proposal = (object?)null, confirmed = ConfirmedDto(epic), templateUpdate = TemplateUpdate(epic), updateAvailable = TemplateUpdate(epic) is not null };
        if (epic?.WorkflowProposal is { } p)
            return new
            {
                proposal = new
                {
                    state = "proposed", templateId = p.TemplateId, scope = p.Scope, skipped = p.Skipped,
                    rationale = p.Rationale, proposedAt = p.ProposedAt, model = p.Model,
                    needsHuman = p.NeedsHuman, doubtReason = p.DoubtReason,
                    // S-RC (разрез d605d245 §1.3): причины рекомендателя по optional-этапам
                    // (id этапа → текст ≤120). Нет причин — null: фронт строк не рисует.
                    stageReasons = p.StageReasons,
                },
                confirmed = (object?)null, templateUpdate = (object?)null, updateAvailable = false,
            };
        return new
        {
            proposal = new { state = "none", reason = reason ?? WorkflowRecommender.ReasonNoAnswer },
            confirmed = (object?)null, templateUpdate = (object?)null, updateAvailable = false,
        };
    }

    // Подтверждённый маршрут для экрана. rationale/needsHuman/doubtReason/proposedAt — только чтение
    // из предложения, которое сервер не стирает; proposedTemplateId показывает, совпал ли выбор
    // человека с предложением (rationale относится к шаблону предложения, не подтверждённого).
    // B3: source — источник выбора (human|model|default), тот же словарь, что пишет ConfirmWorkflow.
    // confirmedByUser/autoConfirmed остаются: старые читатели (фронт B4b) не перепиливаются.
    private static object ConfirmedDto(TaskItem epic)
    {
        var wf = epic.Workflow!;
        var p = epic.WorkflowProposal;
        return new
        {
            templateId = wf.TemplateId, scope = wf.Scope, skipped = wf.Skipped,
            confirmedVersion = wf.ConfirmedVersion, confirmedAt = wf.ConfirmedAt,
            confirmedByUser = wf.ConfirmedByUser, autoConfirmed = wf.AutoConfirmed,
            source = wf.ConfirmationSource,
            dismissedUpdateVersion = wf.DismissedUpdateVersion,
            proposedTemplateId = p?.TemplateId, rationale = p?.Rationale, needsHuman = p?.NeedsHuman,
            doubtReason = p?.DoubtReason, proposedAt = p?.ProposedAt,
            // S-RC: причины предложения доезжают и к подтверждённому маршруту (только чтение,
            // как rationale): экран показывает их и после подтверждения.
            stageReasons = p?.StageReasons,
        };
    }

    // Текущая запись шаблона подтверждённого маршрута в каталоге эпика (та же область, что при
    // подтверждении); null — шаблон удалён.
    private WorkflowTemplateEntry? CurrentTemplateEntry(TaskItem epic, FeatureWorkflow wf)
    {
        var scope = wf.Scope == "project" ? WorkflowTemplateScope.Project : WorkflowTemplateScope.Global;
        return templates.List(epic.ProjectId)
            .FirstOrDefault(e => e.Template.Id == wf.TemplateId && e.Scope == scope);
    }

    // «Шаблон изменился» (Ф-2.14/Ф-2.16): версия в каталоге выше подтверждённой И выше отклонённой
    // («Оставить v1») И состав маршрута правда другой — наборы id из Resolve(текущий шаблон,
    // прежние пропуски) и замороженного графа не совпадают. Переименование этапа, правка его
    // промпта, модели или прав состава не касаются: такие правки и так действуют со следующего
    // шага (новые задачи берут текущую версию шаблона), и предупреждения быть не должно.
    // Та же семантика, что у templateChanged на фронте: сравнение наборов id, не порядка.
    private object? TemplateUpdate(TaskItem epic)
    {
        var wf = epic.Workflow!;
        if (CurrentTemplateEntry(epic, wf) is not { } entry) return null;
        var now = entry.Template.Version;
        if (now <= wf.ConfirmedVersion || now <= (wf.DismissedUpdateVersion ?? 0)) return null;
        var currentIds = new HashSet<string>(WorkflowGraph.Resolve(entry.Template, wf.Skipped).Select(s => s.Id), StringComparer.Ordinal);
        if (currentIds.SetEquals(wf.Stages.Select(s => s.Id))) return null;
        // B03 (разрез d605d245 §1.7): между версиями добавлен только interview-этап — состав
        // остальных этапов не менялся, предупреждение на живых фичах с v1 подавляется.
        if (WorkflowTemplateMeta.OnlyInterviewAdded(wf.Stages, entry.Template, wf.Skipped)) return null;
        return new { fromVersion = wf.ConfirmedVersion, toVersion = now };
    }

    // Эпик вызывающего: своя запись или эпик проекта, где у вызывающего право Write — ровно тот
    // же предикат владения, что FeatureOwnerGate.Denied на двери правки (FeatureOwnerGate.cs:95-101:
    // «только владелец» — ProjectRight.Write через IProjectAccess; участнику Write закрыт замком
    // ProjectAccessService.cs:29). Отказ — 404, не 403: существование чужой фичи не раскрываем
    // (тот же смысл, что поиск по GetByOwner в note/hold, TasksController.cs:1319 и :1227).
    private TaskItem? EpicOfCaller(string taskId)
    {
        var epic = tasks.GetById(taskId);
        if (epic is null || epic.Role != TaskRoles.Feature) return null;
        return FeatureOwnerGate.IsOwnerOf(access, UserId, epic) ? epic : null;
    }

    // Изменение эпика доезжает до экрана штатным событием доски (тот же формат, что у hold/note);
    // адресат полной карточки — владелец записи, не тот, кто нажал кнопку.
    private Task TaskBoardAsync(TaskItem epic) =>
        broadcaster.ToTaskBoard(epic.OwnerId!, epic.ProjectId, new TaskChangedMessage("updated", epic), sessions, projects);
}
