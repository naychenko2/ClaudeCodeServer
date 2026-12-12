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
// Г1: граф подтверждённого маршрута строит только WorkflowGraph.Resolve, а его единственная точка
// вызова на пути confirm — WorkflowRouteBuilder.Build (M1, вынос из Confirm): от клиента граф не
// принимается, в теле есть только шаблон, область и id пропускаемых этапов.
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

    // Признак сервисного токена (M1): тот же claim, что у гарда hold/clear в TasksController
    // (JwtService.TokenKindClaim, typ=svc — MCP-обвязка). Маршрут фичи подтверждает и версию
    // шаблона оставляет только человек; сервисному токену обе ручки отвечают 403.
    private bool IsServiceToken =>
        User.FindFirstValue(JwtService.TokenKindClaim) == JwtService.ServiceTokenKind;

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

        // M1: 404 раньше 403 (существование чужой фичи не раскрываем), svc — первой после 404:
        // подтверждение маршрута пишет epic.Workflow только руками человека.
        if (IsServiceToken)
            return StatusCode(403, new { error = "Маршрут подтверждает только человек" });

        var templateId = req?.TemplateId?.Trim() ?? "";
        if (templateId.Length == 0)
            return BadRequest(new { error = "Нужен templateId подтверждаемого шаблона" });

        // req здесь точно не null: пустое тело не прошло проверку templateId выше.
        // M1: построение маршрута (каталог → белый список пропусков → Resolve → гейты, Г1) вынесено
        // в WorkflowRouteBuilder.Build — чистая функция, все отказы 400.
        var route = WorkflowRouteBuilder.Build(templates, epic, templateId, req!.Skipped, req!.Gates);
        if (route is WorkflowRouteBuilder.Result.Fail fail)
            return BadRequest(new { error = fail.Error });
        var built = (WorkflowRouteBuilder.Result.Done)route;

        var workflow = new FeatureWorkflow
        {
            TemplateId = built.Entry.Template.Id,
            Scope = built.Entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
            Stages = built.Stages,
            Skipped = built.Skipped,
            Gates = built.AppliedGates,
            ConfirmedVersion = built.Entry.Template.Version,
            ConfirmedAt = DateTime.UtcNow,
            ConfirmedByUser = true,
        };

        // И7: единственный путь записи epic.Workflow. B1 (разрез 6c51a42a §1): ручное подтверждение
        // всегда human — источник ставит TaskManager, клиент своего source не присылает.
        // F-A2-back: с гейтами — проверка «маршрут уже подтверждён» под замком (requireUnconfirmed):
        // автоподтверждение между чтением эпика выше и записью не должно затираться гейтами человека.
        // req не null: пустое тело не прошло проверку templateId выше (тот же довод, что был у
        // переменной gates до выноса построения в WorkflowRouteBuilder).
        var written = tasks.ConfirmWorkflow(taskId, workflow, false, WorkflowConfirmationSources.Human,
            req!.Gates is not null, out var alreadyConfirmed);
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
        // M1: svc — первой после 404 (порядок проверок прежний): версию шаблона оставляет человек.
        if (IsServiceToken)
            return StatusCode(403, new { error = "Версию шаблона оставляет только человек" });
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

    // ─── M3 (разрез 6fa30f10 §2): мандат, заявки, откат ─────────────────────────────────
    // Тонкие ручки над методами M2 (TaskManager.IssueMandate/RevokeMandate/ApproveRequest/
    // RejectRequest/Rollback): логики правил здесь нет — только вызов сервиса, построение цели
    // тем же WorkflowRouteBuilder (Г1) и маппинг кодов отказа в HTTP. Каждая ручка: EpicOfCaller
    // (чужой/нет-фича — 404, существование не раскрываем), затем 403 сервисному токену: мандат,
    // решение по заявке и откат — только руками человека (инвариант: svc-токен не пишет маршрут
    // и мандат через REST; MCP-пути выдачи нет — M4).

    // Тело выдачи мандата. templateId — целевой шаблон (null/пусто — тот же шаблон, что в
    // подтверждённом маршруте: разрешены только пропуски). skipped — этапы, которые человек
    // РАЗРЕШАЕТ снять агенту (AllowedSkips): цель строится со всеми ними (максимальный случай),
    // агент вправе взять подмножество (WorkflowChangeRules.Covers). expiresInHours 1..168,
    // по умолчанию 24; reason ≤200 — текст человека.
    public record MandateRequest(string? TemplateId, List<string>? Skipped, int? ExpiresInHours, string? Reason);

    public record RejectReasonRequest(string? Reason);

    public record RollbackRequest(string? ChangeId);

    // POST /api/tasks/{id}/workflow/mandate — выдача мандата агентской смены маршрута.
    // Отказы (маппинг кодов M2): 409 route_not_confirmed, 409 feature_closed, 400 — нарушение
    // правил цели (WorkflowChangeRules.Check при выдаче), 409 route_changed — если маршрут
    // сменился между чтением эпика выше и замком сервиса (CAS отпечатка внутри IssueMandate).
    [HttpPost("mandate")]
    public async Task<IActionResult> IssueMandate(string taskId, [FromBody] MandateRequest? req)
    {
        if (EpicOfCaller(taskId) is not { } epic) return NotFound(new { error = "Фича не найдена" });
        if (IsServiceToken)
            return StatusCode(403, new { error = "Мандат выдаёт только человек" });

        var hours = req?.ExpiresInHours ?? 24;
        if (hours is < 1 or > 168)
            return BadRequest(new { error = "expiresInHours должен быть целым от 1 до 168 часов." });
        var reason = req?.Reason?.Trim();
        if (reason is { Length: > 200 })
            return BadRequest(new { error = "reason — не длиннее 200 символов." });

        // Предусловия построения цели (коды те же, что вернёт IssueMandate под замком — порядок
        // проверок сервиса повторён, чтобы отказ не зависел от того, успел ли кто-то записать).
        if (epic.Status == TaskItemStatus.Done)
            return Conflict(new { error = WorkflowChangeCodes.FeatureClosed, message = "Фича закрыта: мандат не выдаётся." });
        if (epic.Workflow is not { } wf)
            return Conflict(new { error = WorkflowChangeCodes.RouteNotConfirmed,
                message = "Маршрут не подтверждён: мандат выдаётся на подтверждённый маршрут." });

        // Пустой templateId — тот же шаблон, что в маршруте (TargetTemplateId остаётся null).
        var templateId = req?.TemplateId?.Trim() ?? "";
        var route = WorkflowRouteBuilder.Build(templates, epic,
            templateId.Length == 0 ? wf.TemplateId : templateId, req?.Skipped, null);
        if (route is WorkflowRouteBuilder.Result.Fail fail)
            return BadRequest(new { error = fail.Error });
        var built = (WorkflowRouteBuilder.Result.Done)route;

        // Цель проверки §4 — маршрут со ВСМИ разрешёнными пропусками (максимальный случай:
        // если он проходит правила, любое подмножество пропусков агента тем более проходит).
        var target = new FeatureWorkflow
        {
            TemplateId = built.Entry.Template.Id,
            Scope = built.Entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
            Stages = built.Stages,
            Skipped = built.Skipped,
            Gates = built.AppliedGates,
            ConfirmedVersion = built.Entry.Template.Version,
            ConfirmedAt = DateTime.UtcNow,
        };

        var mandate = new FeatureWorkflowMandate
        {
            IssuedAt = DateTime.UtcNow,
            IssuedByUserId = UserId,
            ExpiresAt = DateTime.UtcNow.AddHours(hours),
            BaseFingerprint = WorkflowChangeRules.Fingerprint(wf),
            TargetTemplateId = templateId.Length == 0 ? null : built.Entry.Template.Id,
            TargetScope = templateId.Length == 0
                ? null
                : built.Entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
            AllowedSkips = built.Skipped,
            Reason = reason,
        };

        var result = tasks.IssueMandate(taskId, target, mandate);
        if (!result.Applied) return Failure(result);
        await TaskBoardAsync(result.Epic!);
        return Ok(new { mandate = result.Epic!.WorkflowMandate });
    }

    // DELETE /api/tasks/{id}/workflow/mandate — отзыв активного мандата (revoked). Идемпотентен:
    // отзыва не было — тот же 200 с mandate=null; used/revoked не трогаются (сервис).
    [HttpDelete("mandate")]
    public async Task<IActionResult> RevokeMandate(string taskId)
    {
        if (EpicOfCaller(taskId) is not { }) return NotFound(new { error = "Фича не найдена" });
        if (IsServiceToken)
            return StatusCode(403, new { error = "Мандат отзывает только человек" });

        var updated = tasks.RevokeMandate(taskId);
        if (updated is null) return NotFound(new { error = "Фича не найдена" });
        await TaskBoardAsync(updated);
        return Ok(new { mandate = (object?)null });
    }

    // POST /api/tasks/{id}/workflow/requests/{rid}/approve — одобрение заявки человеком: сервис
    // применяет ЕЁ (source human, RequestId в журнале), CAS по BaseFingerprint заявки внутри
    // замка. Проигравший гонку с подтверждением человека получает 409 route_changed; заявка не
    // pending (решена/вытеснена) — 409 not_pending; цель уже не строится — 400 invalid_target.
    [HttpPost("requests/{rid}/approve")]
    public async Task<IActionResult> ApproveRequest(string taskId, string rid)
    {
        if (EpicOfCaller(taskId) is not { }) return NotFound(new { error = "Фича не найдена" });
        if (IsServiceToken)
            return StatusCode(403, new { error = "Заявку рассматривает только человек" });

        var result = tasks.ApproveRequest(taskId, rid);
        if (!result.Applied) return Failure(result);
        await TaskBoardAsync(result.Epic!);
        return Ok(new { workflow = result.Epic!.Workflow, changeId = result.ChangeId });
    }

    // POST /api/tasks/{id}/workflow/requests/{rid}/reject { reason? } — отклонение заявки.
    // Reason человека в модели не хранится (поле Reason заявки — недоверенный текст агента,
    // M2): принимается и проверяется по бюджету, но не записывается. Заявка не pending — 409.
    [HttpPost("requests/{rid}/reject")]
    public async Task<IActionResult> RejectRequest(string taskId, string rid, [FromBody] RejectReasonRequest? req)
    {
        if (EpicOfCaller(taskId) is not { }) return NotFound(new { error = "Фича не найдена" });
        if (IsServiceToken)
            return StatusCode(403, new { error = "Заявку рассматривает только человек" });

        var reason = req?.Reason?.Trim();
        if (reason is { Length: > 200 })
            return BadRequest(new { error = "reason — не длиннее 200 символов." });

        var updated = tasks.RejectRequest(taskId, rid);
        if (updated is null) return NotFound(new { error = "Фича не найдена" });
        // Отказ «не pending» сервис не различает (пишет только pending → rejected), поэтому
        // состояние читается после вызова: не та заявка/уже решена — 409, запись не менялась.
        if (updated.WorkflowChangeRequest is not { State: FeatureWorkflowChangeRequestStates.Rejected } rejected
            || rejected.Id != rid)
            return Conflict(new { error = WorkflowChangeCodes.NotPending,
                message = "Заявка не найдена или уже не ожидает решения." });
        await TaskBoardAsync(updated);
        return Ok(new { request = updated.WorkflowChangeRequest });
    }

    // POST /api/tasks/{id}/workflow/rollback { changeId } — откат к последнему маршруту из
    // журнала: только ПОСЛЕДНЯЯ запись (иначе 409 not_last_change — маршрут после неё менялся);
    // восстанавливает Previous целиком, Gates включительно. Откат — действие человека, §4-запреты
    // к нему не применяются (сервис, разрез §6).
    [HttpPost("rollback")]
    public async Task<IActionResult> Rollback(string taskId, [FromBody] RollbackRequest? req)
    {
        if (EpicOfCaller(taskId) is not { }) return NotFound(new { error = "Фича не найдена" });
        if (IsServiceToken)
            return StatusCode(403, new { error = "Откат выполняет только человек" });

        var changeId = req?.ChangeId?.Trim() ?? "";
        if (changeId.Length == 0)
            return BadRequest(new { error = "Нужен changeId откатываемой записи журнала." });

        var result = tasks.Rollback(taskId, changeId);
        if (!result.Applied) return Failure(result);
        await TaskBoardAsync(result.Epic!);
        return Ok(new { workflow = result.Epic!.Workflow, changeId = result.ChangeId });
    }

    // Маппинг кодов отказа M2 в HTTP (разрез §2): только коды таблицы, без 500. Состояния
    // конфликтуют с текущим маршрутом/журналом — 409; нарушение правил и невалидная цель — 400;
    // «не найдено» — 404. Неизвестный код защищённо становится 400: 500 наружу не выходит.
    // (Все коды таблицы разрез §2 перечислены явно; ветка по умолчанию — страховка, не путь.)
    private IActionResult Failure(WorkflowChangeResult result)
    {
        var body = new { error = result.Code, message = result.Error };
        return result.Code switch
        {
            WorkflowChangeCodes.NotFound => NotFound(new { error = "Фича не найдена" }),
            WorkflowChangeCodes.RouteNotConfirmed or WorkflowChangeCodes.FeatureClosed
                or WorkflowChangeCodes.RouteChanged or WorkflowChangeCodes.NotPending
                or WorkflowChangeCodes.NotLastChange => Conflict(body),
            _ => BadRequest(body),
        };
    }

    // ─── GET: аддитивные поля смена-механизма (M3, разрез §2) ─────────────────────────────

    // pendingRequest — только актуальная pending-заявка (решённые/вытесненные не отдаём).
    private static object? PendingRequestDto(TaskItem? epic) =>
        epic?.WorkflowChangeRequest is { State: FeatureWorkflowChangeRequestStates.Pending } r ? r : null;

    // Журнал — НОВЫЕ ПЕРВЫМИ (контракт GET-поля); в сторе порядок обратный (старшие — в начале).
    // Глубина ≤10 держится записью (WorkflowChangeRules.MaxHistoryEntries), здесь не режем.
    private static List<FeatureWorkflowChange> HistoryNewestFirst(TaskItem? epic) =>
        epic?.WorkflowHistory is { Count: > 0 } h ? [.. h.AsEnumerable().Reverse()] : [];

    private static FeatureWorkflowChange? LastChange(TaskItem? epic) =>
        epic?.WorkflowHistory is { Count: > 0 } h ? h[^1] : null;

    // Тело ответа подбора и GET: предложение и подтверждённый маршрут. proposal — только у
    // неподтверждённого эпика (state proposed | none c reason), у подтверждённого — null.
    private object WorkflowState(TaskItem? epic, string? reason)
    {
        // M3: поля механизма смены маршрута аддитивны — добавлены во все три ветки ответа.
        if (epic?.Workflow is not null)
            return new { proposal = (object?)null, confirmed = ConfirmedDto(epic), templateUpdate = TemplateUpdate(epic), updateAvailable = TemplateUpdate(epic) is not null,
                mandate = (object?)epic?.WorkflowMandate, pendingRequest = PendingRequestDto(epic),
                history = HistoryNewestFirst(epic), lastChange = (object?)LastChange(epic) };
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
                mandate = (object?)epic?.WorkflowMandate, pendingRequest = PendingRequestDto(epic),
                history = HistoryNewestFirst(epic), lastChange = (object?)LastChange(epic),
            };
        return new
        {
            proposal = new { state = "none", reason = reason ?? WorkflowRecommender.ReasonNoAnswer },
            confirmed = (object?)null, templateUpdate = (object?)null, updateAvailable = false,
            mandate = (object?)epic?.WorkflowMandate, pendingRequest = PendingRequestDto(epic),
            history = HistoryNewestFirst(epic), lastChange = (object?)LastChange(epic),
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
