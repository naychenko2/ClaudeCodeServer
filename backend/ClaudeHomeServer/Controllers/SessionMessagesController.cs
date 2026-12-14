using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using ClaudeHomeServer.Filters;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Sessions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Единый доступ к сообщениям сессии по её id — и чаты вне проекта, и проектные сессии
// (в отличие от ChatsController/SessionsController, привязанных к типу сессии).
[ApiController]
[Authorize]
[Route("api/sessions/{sessionId}")]
public class SessionMessagesController(SessionManager sessions, SessionMessagingService messaging,
    PromptSnapshotStore promptSnapshots, PromptAuditService promptAudit) : ControllerBase
{
    // DefaultMapInboundClaims = false → sub не ремапится в NameIdentifier, читаем напрямую
    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;

    // Максимальная длина текста одного сообщения в выдаче.
    // internal — компактную историю рендерит и WorkspaceToolset (chats_history, ADR-012 волна 3)
    internal const int MaxTextLength = 2000;

    // Сессия текущего пользователя, видимая ему (S2d-3a): у проектной — владелец проекта,
    // у чата — сама сессия; чужой приватный чат не виден даже владельцу. Чужая/несуществующая
    // — как отсутствующая (404). Владелец резолвится в SessionManager.
    private Models.Session? OwnedSession(string sessionId) => sessions.GetOwnedVisible(sessionId, UserId);

    // Чат, который человек ВИДИТ (в т.ч. участник общего проекта): только для чтения. Снимки
    // промпта, разбор, запись и очередь остаются на OwnedSession — в S1 участник чаты не пишет.
    private Models.Session? VisibleSession(string sessionId) => sessions.GetAccessible(sessionId, UserId)?.Session;

    // GET /api/sessions/{sid}/prompt/{snapshotId} — что ушло модели на этом ходу
    // (секции системного промпта, текст хода, аргументы запуска, доступная часть слоя CLI).
    // Тексты файлов слоя CLI по умолчанию НЕ отдаются — один CLAUDE.md с раскрытыми
    // импортами весит десятки КБ, а разворачивают его редко: вместо текста идёт size,
    // а сам текст берётся ниже по требованию. withFiles=true — отдать всё разом.
    // 404 — снимка нет: штатный случай, его вытеснил ретеншн последних 50 ходов чата.
    [HttpGet("prompt/{snapshotId}")]
    public IActionResult GetPromptSnapshot(string sessionId, string snapshotId,
        [FromQuery] bool withFiles = false)
    {
        var session = OwnedSession(sessionId);
        if (session is null) return NotFound();

        // Путь строим от id РЕЗОЛВНУТОЙ сессии, а не от строки из URL: та становится
        // сегментом пути к файлу (стор её тоже валидирует, но полагаться на это не станем)
        var snapshot = promptSnapshots.Load(session.Id, snapshotId);
        if (snapshot is null) return NotFound();

        if (!withFiles && snapshot.CliLayer?.Files is { Count: > 0 } files)
            snapshot = snapshot with
            {
                CliLayer = snapshot.CliLayer with
                {
                    Files = [.. files.Select(f => f with { Text = "", Size = f.Text.Length })],
                },
            };

        return Ok(snapshot);
    }

    // GET /api/sessions/{sid}/prompt/{snapshotId}/file?key= — текст одного файла слоя CLI.
    // Ленивый догруз для строк, которые человек раскрыл: ключ — путь файла из снимка.
    [HttpGet("prompt/{snapshotId}/file")]
    public IActionResult GetPromptSnapshotFile(string sessionId, string snapshotId,
        [FromQuery] string? key)
    {
        var session = OwnedSession(sessionId);
        if (session is null) return NotFound();
        if (string.IsNullOrWhiteSpace(key)) return BadRequest(new { error = "Не указан файл" });

        // Ключ сверяется со списком ИЗ СНИМКА, а не читается с диска: наружу отдаётся
        // только то, что мы сами туда положили при сборке хода
        var file = promptSnapshots.Load(session.Id, snapshotId)?.CliLayer?.Files
            ?.FirstOrDefault(f => f.Key == key);

        return file is null ? NotFound() : Ok(file);
    }

    // POST /api/sessions/{sid}/prompt/{snapshotId}/analyze — разбор промпта хода моделью
    // («что лишнее и как сократить»). По умолчанию наружу уходят только метаданные секций;
    // includeText=true — человек осознанно разрешил приложить фрагменты их текста.
    [HttpPost("prompt/{snapshotId}/analyze")]
    public async Task<IActionResult> AnalyzePromptSnapshot(string sessionId, string snapshotId,
        [FromBody] AnalyzePromptRequest? req, CancellationToken ct)
    {
        var session = OwnedSession(sessionId);
        if (session is null) return NotFound();

        var snapshot = promptSnapshots.Load(session.Id, snapshotId);
        if (snapshot is null) return NotFound();

        string? result;
        try
        {
            result = await promptAudit.AnalyzeAsync(
                session.Id, snapshot, req?.IncludeText ?? false, UserId, ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // Исполнитель места prompt-audit не настроен либо вход в claude протух —
            // отдаём причину текстом: по «не удалось разобрать» человек ничего не починит
            return BadRequest(new { error = $"Разбор не удался: {ex.Message}" });
        }

        // null — по этой сессии разбор уже идёт: второй вызов был бы вторым платным
        if (result is null) return Conflict(new { error = "Разбор этого чата уже идёт" });

        return string.IsNullOrWhiteSpace(result)
            ? BadRequest(new { error = "Модель для разбора вернула пустой ответ — проверьте, кто назначен на место «Разбор промпта хода» в «Поставщиках моделей»" })
            : Ok(new { analysis = result });
    }

    // GET /api/sessions/{sid}/history?limit= — последние N сообщений (компактно, тексты усечены)
    [HttpGet("history")]
    public async Task<IActionResult> GetHistory(string sessionId, [FromQuery] int limit = 20)
    {
        var session = VisibleSession(sessionId);
        if (session is null) return NotFound();

        var all = await sessions.GetHistoryAsync(sessionId);
        var items = all
            .Select(ToItem)
            .Where(i => i is not null)
            .ToList();
        var take = Math.Clamp(limit, 1, 200);

        return Ok(new
        {
            sessionId = session.Id,
            name = session.Name,
            projectId = session.ProjectId,
            status = session.Status.ToString().ToLower(),
            total = items.Count,
            items = items.Skip(Math.Max(0, items.Count - take)),
        });
    }

    // POST /api/sessions/{sid}/messages — отправка сообщения в сессию (REST-канал агентов,
    // chats_send). wait="turn" — ждать завершения хода до timeoutSec (clamp 5..240, дефолт 90);
    // wait="none" — не ждать. Истёкший таймаут НЕ отменяет ход целевой сессии.
    // deliver (steer|queue|preempt) / legacy preempt — режим доставки передаётся сервису как есть
    // (AG-1); его сочетание и неизвестное значение — 400 до вызова, без побочных эффектов.
    // Оркестрация (глубина, персона-отправитель, квота пробуждения штаба, рефанд) —
    // SessionMessagingService: та же точка обслуживает WorkspaceToolset (ADR-012, волна 3),
    // дубль в тулсете гарантировал бы рассинхрон веток.
    [HttpPost("messages")]
    // Анти-рекурсия: делегированный ход не пишет в третьи чаты (раньше — срезанием секции
    // chats из состава инструментов wsp, что перезапускало процесс CLI со всеми MCP)
    [DenyOnDelegatedTurn("Отправка сообщения в другой чат")]
    public async Task<IActionResult> PostMessage(string sessionId, [FromBody] SendSessionMessageRequest req)
    {
        // Заголовки канала агентов: сессия-вызыватель (глубина делегирования и квота штаба
        // считаются по ней) и сессия-отправитель (лицо персоны у получателя). Заголовок
        // X-Agent-Depth — фолбэк глубины для прямых вызовов REST-канала без вызывателя.
        var agentDepth = Request.Headers.TryGetValue("X-Agent-Depth", out var dh)
            && int.TryParse(dh.FirstOrDefault(), out var d) ? Math.Max(0, d) : 0;
        var caller = Request.Headers.TryGetValue(McpEndpoints.CallerSessionHeader, out var ch)
            ? ch.FirstOrDefault() : null;
        var sender = Request.Headers.TryGetValue("X-Sender-Session-Id", out var sh)
            ? sh.FirstOrDefault() : null;

        // AG-1: режим доставки — либо deliver, либо legacy preempt: оба сразу это противоречие,
        // а не комбинация; неизвестное значение не сводится к дефолту. 400 — до всякого
        // вызова сервиса, без побочных эффектов (тот же порядок, что у аргументных проверок
        // в тулсете). Omitted preempt — null: дефолт резолвит одной точкой сервис (AG-2),
        // контроллер его не дублирует
        if (req.Deliver is not null && req.Preempt is not null)
            return BadRequest(new { error = "deliver и preempt нельзя указать вместе — выбери одно: "
                + "deliver (steer|queue|preempt) или legacy preempt" });
        if (req.Deliver is { Length: > 0 } && req.Deliver is not ("steer" or "queue" or "preempt"))
            return BadRequest(new { error = "Неизвестное значение deliver: steer|queue|preempt" });

        // Ход и его очередь — право RunTurn, не владение (S1-7); редактору открыто в S2a-10
        if (sessions.DenyTurn(sessionId, UserId) is { } denied) return denied;
        // Ключ чата — арендатор (владелец проекта), а не вызывающий: редактор отправляет в чужой каталог
        var tenantId = (sessions.GetById(sessionId) is { } chat ? sessions.ResolveOwnerId(chat) : null) ?? UserId;
        var outcome = await messaging.SendAsync(tenantId, sessionId, req.Text,
            caller, sender, agentDepth, req.Wait, req.TimeoutSec,
            deliver: req.Deliver, preempt: req.Preempt, actorUserId: UserId);
        return outcome switch
        {
            SessionMessagingService.SendOutcome.NotFound => NotFound(),
            SessionMessagingService.SendOutcome.EmptyText => BadRequest(new { error = "Текст сообщения пуст" }),
            SessionMessagingService.SendOutcome.TeamWakeDenied w => StatusCode(StatusCodes.Status403Forbidden, new
            {
                error = $"Сообщение в чат-штаб недоступно: {w.Reason}. Доложи результат "
                    + "в своей задаче — координатор увидит его, когда человек разрешит продолжить.",
            }),
            SessionMessagingService.SendOutcome.Busy b => Conflict(new
            {
                status = "busy",
                currentStatus = b.CurrentStatus.ToString().ToLower(),
                hint = b.CurrentStatus == Models.SessionStatus.Waiting
                    ? "сессия ждёт подтверждения человека — не вклинивайся; не ретраить чаще раза в 30 секунд и не более 2 раз"
                    : "сессия сейчас выполняет ход — попробуй позже; не ретраить чаще раза в 30 секунд и не более 2 раз",
            }),
            // Сессия была занята — сообщение принято и уйдёт после текущего хода. Ответа
            // ждать не на чем: ход чужой, поэтому даже при wait=turn возвращаем 202.
            SessionMessagingService.SendOutcome.Queued q => Accepted(new
            {
                status = "queued",
                position = q.Position,
                duplicate = q.Duplicate,
                hint = q.Duplicate
                    ? "такое же сообщение уже стоит в очереди — повторно не отправляй"
                    : "чат занят: сообщение доставлено в очередь и уйдёт после текущего хода. Не ретрай — ответ смотри через chats_history",
            }),
            SessionMessagingService.SendOutcome.QueueFull f => StatusCode(429, new
            {
                status = "queue_full",
                limit = f.Limit,
                hint = $"в очереди чата уже {f.Limit} сообщений — дождись, пока он их разберёт",
            }),
            // Х-W4-73 (дефект 358bfe10): ход детского чата запускает только его
            // владелец-ребёнок (ADR-041 И9′, решение 85). Текст — тот же, что у хаб-пути
            // (он рождается в TurnIntake.ChildTurnRefusal, здесь только переносится); 409, а
            // не 202 running: ход не начался и не начнётся, «попробуй позже» здесь — ложь.
            SessionMessagingService.SendOutcome.ChildTurnRefused r => Conflict(new
            {
                error = r.Reason,
                code = ChildTurnOwnerOnlyCode,
            }),
            SessionMessagingService.SendOutcome.Completed c => Ok(new
            {
                status = "completed",
                reply = c.Reply,
                durationMs = c.DurationMs,
                costUsd = c.CostUsd,
            }),
            // AG-1 доработка (вердикт 287e0d21): Steered — реплика принята ИДУЩИМ ходом
            // получателя, отдельного ответа на неё не будет. Это не «running»: та ветка
            // обещает результат через chats_history, а здесь результата нет по построению —
            // внешний контракт обязан различать «принято в идущий ход» и «ход продолжается».
            SessionMessagingService.SendOutcome.Steered => Accepted(new
            {
                status = "steered",
                hint = "принято в идущий ход; отдельного ответа на эту реплику не будет",
            }),
            // Running: wait=none либо истёк таймаут — ход продолжается
            _ => Accepted(new
            {
                status = "running",
                hint = "ход продолжается — результат позже через chats_history",
            }),
        };
    }


    // POST /api/sessions/{sid}/report — отчёт «наверх», в родительский чат (chats_report_up).
    // Промежуточный отчёт по ходу работы: карточка ложится в ленту родителя бесплатно, ход
    // ему НЕ запускается — он увидит отчёт на своём следующем ходу. Финальный доклад по
    // завершении задачи отправляет сам сервер (TaskExecutionService), и он уже с ходом.
    // Оркестрация (гейт B5 «уже доложено», blocker-режим) — SessionMessagingService.
    [HttpPost("report")]
    // Как и chats_send: делегированный ход не пишет в чужие чаты. Главный сценарий это не
    // задевает — ход чата-исполнителя запускает сервер (глубина 0), а не chats_send; гейт
    // закрывает лишь эскалацию с уже делегированного хода, поверх лимита цепочки.
    // Липкая часть делегированности (живые фоновые агенты прошлого делегированного хода при
    // текущем ходе глубины 0) отчёт не закрывает.
    [DenyOnDelegatedTurn("Отчёт в вышестоящий чат", AllowOnStickyRun = true)]
    public async Task<IActionResult> ReportUp(string sessionId, [FromBody] ReportUpRequest req)
    {
        var outcome = await messaging.ReportUpAsync(UserId, sessionId, req.Text, req.Blocker);
        return outcome switch
        {
            SessionMessagingService.ReportOutcome.EmptyText => BadRequest(new { error = "Текст отчёта пуст" }),
            SessionMessagingService.ReportOutcome.AlreadyReported => Ok(new
            {
                status = "already_reported",
                hint = "доклад о завершении этой задачи постановщик уже получил — повторять не нужно",
            }),
            SessionMessagingService.ReportOutcome.NotFound => NotFound(),
            SessionMessagingService.ReportOutcome.NoParent => BadRequest(new
            {
                status = "no_parent",
                hint = "у этого чата нет родительского — отчитываться некуда",
            }),
            SessionMessagingService.ReportOutcome.TooDeep => BadRequest(new
            {
                status = "too_deep",
                hint = "цепочка автоматических отчётов слишком длинная — доложи человеку в своём чате",
            }),
            _ => Ok(new { status = "delivered", hint = "отчёт лёг в ленту родительского чата" }),
        };
    }


    // GET /api/sessions/{sid}/pending — сообщения, ждущие конца текущего хода
    [HttpGet("pending")]
    public IActionResult GetPending(string sessionId)
    {
        if (VisibleSession(sessionId) is null) return NotFound();
        return Ok(sessions.GetPending(sessionId).Select(p => new
        {
            id = p.Id,
            text = p.Text,
            senderPersonaId = p.SenderPersonaId,
            senderOrigin = p.SenderOrigin,
            enqueuedAt = p.EnqueuedAt,
            senderChatName = p.SenderChatName,
            // SteerRestore (W2-INTAKE) — та же пользовательская реплика, не агентская подача:
            // REST-представление совпадает с SignalR (VisiblePending).
            kind = p.Kind is ClaudeHomeServer.Services.Sessions.PendingKind.User
                or ClaudeHomeServer.Services.Sessions.PendingKind.SteerRestore ? "user" : "agent",
            attachedPaths = p.AttachedPaths,
            mode = p.Kind is ClaudeHomeServer.Services.Sessions.PendingKind.User
                or ClaudeHomeServer.Services.Sessions.PendingKind.SteerRestore ? p.Mode : null,
            // B3: допуск к перебою по id — тот же признак записи, что у SignalR-снимка
            // (QueuedMessage.Preemptable), одной точкой правды с PreemptForPending.
            preemptable = p.Preemptable,
        }));
    }

    // Машинный код «не отправитель» (S2a-10b): единственный адресат отказа «не доставлять».
    private const string NotSenderCode = "not_sender";

    // Машинный код отказа хода в детском чате не-владельцу (Х-W4-73, ADR-041 И9′ решение 85):
    // тот же ряд, что child_subject_project (создание чата) и child_subject_persona — одна
    // граница, свой код на каждую её дверь. Текст отказа — из ядра (TurnIntake.ChildTurnRefusal),
    // здесь он только переносится наружу.
    private const string ChildTurnOwnerOnlyCode = "child_turn_owner_only";

    // DELETE /api/sessions/{sid}/pending/{messageId} — «не доставлять» сообщение из очереди
    // (крестик на карточке-призраке). 404 — уже доставлено или отменено.
    [HttpDelete("pending/{messageId}")]
    public async Task<IActionResult> CancelPending(string sessionId, string messageId)
    {
        // «Не доставлять» — только тому, кто поставил сообщение, или владельцу чата (S2a-10b): чужое
        // сообщение не снимает ни другой участник, ни читатель. 404 — чата не видно (существование
        // не раскрываем), 403 not_sender — не автор и не владелец. Отправитель читается из очереди
        // под её PendingLock (SessionManager.PendingSentBy) — под тем же замком, под которым
        // сообщение в неё ставится.
        if (sessions.GetAccessible(sessionId, UserId) is null) return NotFound();
        if (sessions.PendingSentBy(sessionId, messageId) != UserId
            && sessions.GetWithRight(sessionId, UserId, Services.Access.ProjectRight.Configure) is null)
            return StatusCode(StatusCodes.Status403Forbidden,
                new { error = "Сообщение из очереди снимает только его автор или владелец", code = NotSenderCode });
        return await sessions.CancelPendingAsync(sessionId, messageId) ? NoContent() : NotFound();
    }

    // POST /api/sessions/{sid}/pending/preempt?messageId=... — прервать идущий ход и доставить
    // ждущее сообщение сейчас (кнопка на карточке очереди). Обычная отправка ход не прерывает —
    // это осознанный перебой. messageId — перебой ради КОНКРЕТНОЙ записи (в т.ч. агентской и не
    // первой): она встаёт в голову очереди и уходит следующей; без id — прежняя голова очереди.
    // 204 — прервали / уже взведено / запись переставлена (прогон успел смениться); 409 с
    // машинным кодом — честный отказ, клиент по нему решает, что показать.
    [HttpPost("pending/preempt")]
    public IActionResult PreemptForPending(string sessionId, [FromQuery] string? messageId = null)
    {
        // Перебой убивает идущий ход — владелец или автор этого хода (S2a-10). Гейт ДО любого
        // изменения очереди: отказ участнику не должен даже переставлять записи.
        if (sessions.DenyTurnAuthor(sessionId, UserId) is { } denied) return denied;
        return PreemptResult(sessions.PreemptForPending(sessionId, messageId));
    }

    // Маппинг исхода перебоя в HTTP-ответ. Машинный код живёт в body.code — по нему фронт
    // отличает «эту запись уже доставили» от «идёт цикл» и «прерывать нечего», а не по тексту.
    internal static IActionResult PreemptResult(PendingPreemptOutcome outcome) => outcome switch
    {
        PendingPreemptOutcome.Preempted
            or PendingPreemptOutcome.AlreadyArmed
            or PendingPreemptOutcome.Promoted => new NoContentResult(),
        PendingPreemptOutcome.AlreadyDelivered => new ConflictObjectResult(new
        {
            error = "Это сообщение уже доставлено, отменено или ждёт устройство — прерывать ход незачем",
            code = "already_delivered",
        }),
        PendingPreemptOutcome.LoopActive => new ConflictObjectResult(new
        {
            error = "Идёт цикл «до готово»: сообщение доставится штатно по его ходу",
            code = "loop_active",
        }),
        PendingPreemptOutcome.NotPreemptable => new ConflictObjectResult(new
        {
            error = "Эту запись нельзя доставить перебоем",
            code = "not_preemptable",
        }),
        _ => new ConflictObjectResult(new
        {
            error = "Прерывать нечего: ход уже завершился или очередь пуста",
            code = "nothing_to_preempt",
        }),
    };

    // DELETE /api/sessions/{sid}/auto-allow?tool=Bash — снять инструмент с «Разрешать всегда»
    // этого чата (список — Session.AutoAllowTools). Отдаёт обновлённую сессию, как соседние
    // точки смены настроек чата (PUT /mode, /loop): фронту не нужен доборный GET.
    // Идемпотентно: инструмента в списке не было — та же 200 с текущей сессией.
    [HttpDelete("auto-allow")]
    public IActionResult RemoveAutoAllow(string sessionId, [FromQuery] string? tool)
    {
        var session = OwnedSession(sessionId);
        if (session is null) return NotFound();
        if (string.IsNullOrWhiteSpace(tool)) return BadRequest(new { error = "Не указан инструмент" });
        // Работаем по id РЕЗОЛВНУТОЙ сессии, а не по строке из URL (как в снимках промпта)
        var updated = sessions.RemoveAutoAllowTool(session.Id, tool.Trim());
        return updated is null ? NotFound() : Ok(updated);
    }

    // Компактное представление сообщения истории; служебные записи (thinking, file_changed,
    // стоимость, границы компакции) в выдачу не попадают.
    // internal — тот же срез отдаёт WorkspaceToolset (chats_history): дубль маппинга разъехался
    // бы с REST-контрактом молча
    internal static object? ToItem(StoredMessage m) => m switch
    {
        StoredUserMessage u => new { kind = "user", text = Truncate(u.Text), viaAgent = u.ViaAgent, senderPersonaId = u.SenderPersonaId, auto = u.Auto },
        // Текст сабагента (ParentToolUseId != null) — внутренность его карточки, в дайджест не идёт
        StoredTextMessage { ParentToolUseId: null } t => new { kind = "assistant", text = Truncate(t.Text), personaId = t.PersonaId },
        StoredToolUseMessage t => new { kind = "tool", name = t.Name, isError = t.IsError } as object,
        StoredResultMessage r => new { kind = "result", subtype = r.Subtype, numTurns = r.NumTurns },
        StoredErrorMessage e => new { kind = "error", text = Truncate(e.Text) },
        // Без неё агент видел бы вопрос человека без ответа, как у зависшего хода
        StoredInterruptedMessage => new { kind = "interrupted" },
        _ => null,
    };

    internal static string Truncate(string text) =>
        text.Length <= MaxTextLength ? text : text[..MaxTextLength] + "…";
}

// Wait: "turn" (дефолт) — ждать завершения хода, "none" — вернуть 202 сразу.
// TimeoutSec клампится в 5..240 секунд.
// Deliver (steer|queue|preempt) и legacy Preempt — режим доставки: оба сразу или неизвестное
// значение — 400 до сервиса; не указано — null, дефолт резолвит SessionMessagingService (AG-2).
public record SendSessionMessageRequest(string? Text, string? Wait = "turn", int? TimeoutSec = 90,
    string? Deliver = null, bool? Preempt = null);

// Разбор промпта хода. IncludeText=true — человек разрешил приложить фрагменты текста
// секций (там recall личных заметок и память персоны); по умолчанию уходят метаданные.
public record AnalyzePromptRequest(bool IncludeText = false);

// Отчёт в родительский чат: текст ложится карточкой, ход родителя не запускается.
// Blocker=true — доклад о блокере: постановщику запускается ход, а в режиме «Командная
// реализация» человек дополнительно получает карточку остановки с кнопками (Э4).
public record ReportUpRequest(string? Text, bool Blocker = false);
