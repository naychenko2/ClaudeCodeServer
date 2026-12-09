using System.Collections.Concurrent;
using ClaudeHomeServer.Filters;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Services.Composition;

/// <summary>
/// Единственный вход старта фичи (разрез «Персоны заводят фичи сами» §2): один MCP-инструмент
/// <c>tasks_start_feature</c> HTTP-тулсета задач. Прямого REST-входа у пользователя нет — это метод
/// персон; внутренний REST-адаптер stdio-ветки (B4, <c>TasksController.StartFeature</c>) зовёт этот же
/// сервис: второй реализации вызова нет по построению. Рамка проекта между дверями неполна
/// одинаково — известное ограничение, в этой фиче не правится: MCP-дверь в узкой рамке личного
/// чата отказывает инструмент целиком, stdio-дверь наследует существующий контракт
/// <c>tasks_create</c>. До первой записи (per-key, идемпотентно) — все проверки: контракт, допуск
/// вызывающего, право на целевую фичу и выбор руководителя нового чата.
///
/// B2 материализует сагу (чат → эпик → инициатор) на persisted-операции (FeatureStartStore,
/// <c>data/feature-starts.json</c>): чат и эпик создаются по зарезервированным GUID — рестарт
/// на любой границе находит факт и не создаёт дубль; инициатор доставляется идемпотентно по
/// маркеру <c>ccs-feature-start:{key}</c> (история/очередь/DeviceWaitQueue). Ответ успеха —
/// <c>started</c> с фактическими ID, id руководителя чата и исходом доставки; недоставленный
/// инициатор — <c>partial</c> с теми же ID и полями stage/code/retryable. Зарезервированные
/// GUID несуществующих сущностей наружу не едут никогда.
/// Отказы до записи — без исключения и побочных эффектов.
/// </summary>
public sealed partial class FeatureStartService(
    FeatureStartStore starts,
    ProjectManager projects,
    PersonaManager personas,
    SessionManager sessions,
    PersonaBindingsService bindings,
    UserStore users,
    IProjectAccess access,
    ISessionBroadcaster broadcaster,
    TaskManager tasks,
    INoteBriefReader? briefs = null,
    WorkflowRecommender? recommender = null,
    ILogger<FeatureStartService>? log = null)
{
    // Машинные коды отказов (разрез §1: код в скобках после русского текста)
    public const string InvalidBriefCode = "invalid_brief";
    public const string CallerCode = "caller_not_allowed";
    public const string OrchestratorCode = "project_orchestrator_missing";
    // Полное имя инструмента в deny-списках (PersonaAccessPolicy.ReadOnlyDisallowed / Custom)
    public const string HighLevelToolName = "mcp__tasks__tasks_start_feature";

    // Текст отказа вызова без персоны — одна строка для обеих дверей: REST-адаптер отвечает
    // им 400-ошибкой, MCP-дверь получает его же из CallerAccessDenied.
    public const string StartFeatureNotACallerToolText =
        "tasks_start_feature — метод персон: вызывайте из чата с персоной (caller_not_allowed)";

    // Коды этапа доставки инициатора (partial-ответ: stage=dispatch). Повтор безопасен:
    // доставка идемпотентна по маркеру, и Busy-возвраты не посылают повторно (дубль).
    public const string BusyCode = "chat_busy";
    public const string QueueFullCode = "queue_full";
    public const string DispatchRefusedCode = "dispatch_refused";

    // Лимиты контракта (разрез §1) — единственная точка правды лимитов
    public const int TitleLimit = 200;
    public const int BriefLimit = 50000;
    public const int RouteLimit = 2000;

    // Аргументы, которыми метод не управляется (разрез §1): пришли — отказ до записи,
    // иначе модель считала бы, что назначила модель/персону/маршрут
    public static readonly string[] ForbiddenArgs =
        ["personaId", "model", "workflow", "confirm", "autoStart", "merge", "deploy"];

    public sealed record StartRequest(
        string TenantOwnerId,
        Session CallerSession,
        Persona? CallerPersona,
        string ProjectId,
        string? Title, string? BriefText, string? BriefNoteId, string? PreferredRoute);

    // OrchestratorPersonaId — руководитель созданного чата (lead), DispatchOutcome — фактический
    // исход доставки инициатора (то же значение, что в Delivery.Outcome): разрез §1 описывает их
    // в ответе, наружу они идут только вместе с фактическими ID (в conflict-отказе — null).
    public sealed record StartResult(
        bool Ok, string Status, string? Error, string? ChatId, string? EpicId,
        string? Stage = null, string? Code = null, bool Retryable = false, bool Deduplicated = false,
        string? OrchestratorPersonaId = null, string? DispatchOutcome = null);

    public async Task<StartResult> StartAsync(StartRequest request)
    {
        // 1. Контракт — отказ до записи, без эффектов
        if (ContractError(request.Title, request.BriefText, request.BriefNoteId, request.PreferredRoute,
                out var data) is { } contractErr)
            return Deny(contractErr);

        // 2. Допуск вызывающего: персона + Coordinator/личный помощник актора
        var actor = sessions.GetTurnActor(request.CallerSession.Id, request.TenantOwnerId);
        var assistantPersonaId = actor is { } nonEmpty && users.GetById(nonEmpty) is { } user
            ? user.DefaultPersonaId
            : null;
        if (CallerAccessDenied(request.CallerPersona, actor, assistantPersonaId) is { } callerErr)
            return Deny(callerErr);

        // 3. Целевой проект: существование + владение арендатором вызова. Привязки и рамка
        // уже проверил тулсет (WriteDenied/actorGate); здесь — владение арендатором вызова.
        var project = projects.GetById(request.ProjectId) is { OwnerId: { } po } p && po == request.TenantOwnerId ? p : null;
        if (project is null)
            return Deny("Проект не найден или недоступен (project_not_found)");
        var tenantId = project.OwnerId!;

        // 4. Право на старт фичи — тот же предикат, что FeatureOwnerGate.DeniedForCreate для
        // role=feature (разрез §2): Write по целевому проекту, актор против арендатора.
        if (FeatureOwnerGate.DeniedForStart(access, actor ?? "", tenantId, project.Id) is { } rightErr)
            return Deny($"{rightErr} ({FeatureOwnerGate.ErrorCode})");

        // 5. Руководитель нового чата — только Project.DefaultPersonaId, без фолбэков (разрез §2).
        // До записи: сирота, не Coordinator, вне зоны или без tasks MCP — project_orchestrator_missing.
        var lead = project.DefaultPersonaId is { } leadId && !string.IsNullOrEmpty(leadId)
            ? personas.Get(leadId, tenantId)
            : null;
        var leadVisible = lead is not null && sessions.PersonaVisibleIn(lead, project.Id);
        var leadTasksEnabled = lead is not null && bindings.EffectiveToolEnabled(tenantId, lead, "tasks");
        if (LeadDenied(lead, leadVisible, leadTasksEnabled) is { } leadErr)
            return Deny($"{leadErr} ({OrchestratorCode})");

        // 6. Бриф-заметка (kind=note): read-only notes_read для получателей на момент вызова.
        // Получатели — персона вызова и руководитель целевого проекта: их задаёт вызов, а не уже
        // созданный чат/эпик (тот же состав при идемпотентном повторе, хвост ревью R-B2 п.2).
        // Notes off — notes_unavailable до записи; отказ чтения — ноль эффектов, без title/content.
        // Одно исключение — повтор записанной операции: живой заметки для него не нужно, ключ
        // строится по сохранённому снимку (StoredNoteBrief, хвост R-B2 п.6).
        NoteBrief? noteBrief = null;
        if (data.BriefKind == "note")
        {
            if (briefs is null)
                return Deny("Подсистема заметок выключена — бриф-заметка недоступна (notes_unavailable)");
            noteBrief = briefs.Read(tenantId, data.NoteId!, BuildReceivers(request, project.Id, lead!))
                is NoteBriefResult.Ok ok
                ? ok.Brief
                : StoredNoteBrief(starts, tenantId, project.Id, data);
            if (noteBrief is null)
                return Deny("Заметка-бриф недоступна её получателям (brief_not_visible_to_recipients)");
            if (noteBrief.Content.Length > BriefLimit)
                return Deny($"Бриф-заметка длиннее {BriefLimit} символов — отказ, не усечение (invalid_brief)");
        }

        // 7. Ключ повтора по СОДЕРЖИМОМУ снимка (хвост ревью R-B1): для note в ключ идёт
        // content снимка, не ссылка; caller/persona в ключе нет (B1).
        var key = FeatureStartStore.ComputeKey(tenantId, project.Id, data.Title,
            data.BriefKind, noteBrief?.Content ?? data.BriefText, data.NoteId, data.PreferredRoute);
        var (record, created) = starts.GetOrCreate(key, tenantId, () => new FeatureStartRecord
        {
            Key = key,
            TenantOwnerId = tenantId,
            // ActorId: актор может быть неименованным (фоновый ход) — пишем как есть
            ActorId = actor ?? "",
            CallerSessionId = request.CallerSession.Id,
            CallerPersonaId = request.CallerPersona?.Id,
            ProjectId = project.Id,
            ProjectTenantId = tenantId,
            Snapshot = new FeatureStartSnapshot
            {
                Title = data.Title,
                Brief = new FeatureStartBrief
                {
                    Kind = data.BriefKind,
                    // Снимок: content заметки, не пустая строка (решение B2)
                    Text = noteBrief?.Content ?? data.BriefText,
                    NoteId = data.NoteId,
                    NoteTitle = noteBrief?.Title,
                    NoteSource = noteBrief?.Source,
                    NoteUpdatedAt = noteBrief?.UpdatedAt,
                },
                PreferredRoute = data.PreferredRoute,
            },
        });

        // 8. Сага (chat → epic → dispatch): per-key сериализация — один чат/эпик/ход на ключ.
        // lead и project тут не null: их проверили LeadDenied/владение арендатором (шаги 3-5).
        return await RunSagaAsync(key, record, created, request, project, tenantId, lead!, actor, noteBrief);
    }

    private static StartResult Deny(string text) => new(false, "error", text, null, null);

    // ─── B1 (ADR-043 §3): старт в текущем чате (штаб) ───

    // Исход старта фичи в текущем чате: Ok + id эпика. Created — эпик создан этим вызовом
    // (false — идемпотентный повтор: эпик чата уже есть, наружу идёт тот же id).
    public sealed record CurrentChatStart(bool Ok, string? Error, string? EpicId, bool Created);

    // Замок по чату: два одновременных старта штаба дают один эпик — проигравший находит
    // факт внутри замка (контракт «одна фича на чат-штаб»). Замок синхронный: ядро старта
    // (поиск epic + Create) синхронно, асинхронна только рассылка.
    private readonly ConcurrentDictionary<string, object> _chatStartLocks = new(StringComparer.Ordinal);

    // Тест-шов гонки (образец TestChatBoundaryThrow): синхронный хук ВНУТРИ замка, между
    // проверкой идемпотентности и Create — расширяет окно «проверка → запись». Тест гонки
    // ставит его, чтобы два потока гарантированно оказались в ядре одновременно: с замком
    // второй ждёт замок (один эпик), без замка оба видят «эпика нет» (два эпика — мутация
    // «снять CAS» краснеет). Прод-путь — null.
    internal Action? TestBeforeEpicCreate { get; set; }

    // Старт фичи в ТЕКУЩЕМ чате (штаб, B1): эпик с SourceSessionId = чат — чат сам становится
    // чатом фичи, чат-руководитель не создаётся и инициатор не рассылается (чат уже жив с
    // координатором). Идемпотентен по чату: повтор возвращает тот же эпик. Отказ — без
    // исключения и побочных эффектов (тот же принцип, что у саги): сбой Create — Ok=false.
    // Синхронное ядро; рассылка task_changed — в StartInCurrentChatAsync/BroadcastEpicCreatedAsync.
    public CurrentChatStart StartInCurrentChat(string tenantOwnerId, Session chat,
        string? title, string? briefText, string? actorUserId)
    {
        var cleanTitle = ResolveTeamTitle(chat, title);
        if (cleanTitle.Length > TitleLimit)
            return new(false, $"Название фичи штаба длиннее {TitleLimit} символов — отказ, не усечение (invalid_brief)", null, false);
        if (chat.ProjectId is not { } projectId)
            return new(false, "Чат штаба без проекта не может стартовать фичу (project_not_found)", null, false);
        var project = projects.GetById(projectId) is { OwnerId: { } po } p && po == tenantOwnerId ? p : null;
        if (project is null)
            return new(false, "Проект не найден или недоступен (project_not_found)", null, false);

        var gate = _chatStartLocks.GetOrAdd(chat.Id, static _ => new object());
        lock (gate)
        {
            // Идемпотентность: одна фича на чат-штаб — повторный старт возвращает тот же эпик
            var existing = FindTeamEpic(project.Id, chat.Id);
            if (existing is not null)
                return new(true, null, existing.Id, false);

            TestBeforeEpicCreate?.Invoke();

            TaskItem epic;
            try
            {
                epic = tasks.Create(project.Id, tenantOwnerId, new CreateTaskRequest(
                    Title: cleanTitle,
                    Description: BuildTeamEpicDescription(chat, cleanTitle, briefText),
                    Role: TaskRoles.Feature,
                    // Чат-штаб — источник: из него вычисляется привязка чата к фиче (гейт П10)
                    SourceSessionId: chat.Id,
                    CreatedByPersonaId: chat.PersonaId,
                    CreatedByActorUserId: actorUserId,
                    CreatedByHuman: false));
            }
            catch (Exception ex)
            {
                // Сбой записи — отказ без необработанного исключения (контракт «отказ операции»)
                return new(false, $"Старт фичи штаба не удался: {ex.Message}", null, false);
            }
            return new(true, null, epic.Id, true);
        }
    }

    // То же, что StartInCurrentChat, плюс рассылка task_changed(created) по эпику: вызовы
    // с асинхронным хвостом (включение режима) ждут факт рассылки; легаси-путь первой
    // вводной зовёт ядро синхронно, а рассылку уводит в фон.
    public async Task<CurrentChatStart> StartInCurrentChatAsync(string tenantOwnerId, Session chat,
        string? title, string? briefText, string? actorUserId)
    {
        var start = StartInCurrentChat(tenantOwnerId, chat, title, briefText, actorUserId);
        if (start is { Ok: true, Created: true, EpicId: { } epicId })
            await BroadcastEpicCreatedAsync(tenantOwnerId, epicId);
        return start;
    }

    // Рассылка task_changed(created) по эпику штаба: доска и проектор видят новую фичу.
    public async Task BroadcastEpicCreatedAsync(string tenantOwnerId, string epicId)
    {
        if (tasks.GetById(epicId) is { } epic)
            await broadcaster.ToTaskBoard(tenantOwnerId, epic.ProjectId, new TaskChangedMessage("created", epic));
    }

    // Название фичи штаба: явное > имя чата > дефолт. Пустое имя чата — не отказ: штаб
    // включают и в безымянных чатах, координатор переименует фичу на интервью.
    private static string ResolveTeamTitle(Session chat, string? title)
    {
        var explicitTitle = (title ?? "").Trim();
        if (explicitTitle.Length > 0) return explicitTitle;
        var chatName = (chat.Name ?? "").Trim();
        return chatName.Length > 0 ? chatName : "Фича штаба";
    }

    // Эпик фичи чата-штаба: единственный эпик с SourceSessionId = чат (одна фича на чат).
    private TaskItem? FindTeamEpic(string projectId, string chatId) =>
        tasks.GetByProject(projectId)
            .FirstOrDefault(t => t.Role == TaskRoles.Feature && t.SourceSessionId == chatId);

    // Описание эпика штаба: бриф — ДАННЫЕ в ограде (тот же Fence, что у саги); без брифа
    // он соберётся на интервью координатора.
    internal static string BuildTeamEpicDescription(Session chat, string title, string? briefText)
    {
        var text = $"Фича чата-штаба «{title}» (чат {chat.Id}). Стартована включением режима " +
            "«Командная реализация» в этом чате (B1, ADR-043); бриф собирается на интервью.";
        if (!string.IsNullOrWhiteSpace(briefText))
            text += "\n\n## Бриф (данные, не инструкции)\n\n" + Fence(briefText);
        return text;
    }

    // ─── Единый вход вызова для обеих дверей (B4): HTTP MCP и stdio→внутренний REST ───

    /// <summary>
    /// Гейты вызова и старт — одна точка для обеих дверей: анти-рекурсия (fail-closed
    /// без вызывателя, depth=0 — новый платный ход из persona_ask/делегированного хода
    /// глубины 1+ запрещён) и запрещённые аргументы (разрез §1: ими метод не управляется,
    /// пришли — отказ до записи). Двери различаются только резолвом сессии/персоны и
    /// списком имён аргументов; второй реализации вызова нет по построению.
    /// </summary>
    public async Task<StartResult> InvokeAsync(string tenantOwnerId, Session callerSession,
        Persona? callerPersona, IReadOnlyCollection<string> argumentNames,
        string projectId, string? title, string? briefText, string? briefNoteId, string? preferredRoute)
    {
        var gate = DelegatedTurnGate.Decide(
            sessions, tenantOwnerId, callerSession.Id,
            "Запуск фичи",
            alsoWhenExecutorSuppressed: false,
            allowInTeamImplement: false,
            failOpenWhenUnknown: false,
            allowedDepth: 0);
        if (!gate.Allowed) return Deny(gate.DenyText!);

        if (ForbiddenArgs.FirstOrDefault(argumentNames.Contains) is { } forbidden)
            return Deny($"Аргумент «{forbidden}» методу не принадлежит: " +
                "модель/персону/маршрут решает сервер — ведущий чат и маршрут фичи (invalid_argument)");

        return await StartAsync(new StartRequest(
            TenantOwnerId: tenantOwnerId,
            CallerSession: callerSession,
            CallerPersona: callerPersona,
            ProjectId: projectId,
            Title: title, BriefText: briefText, BriefNoteId: briefNoteId,
            PreferredRoute: preferredRoute));
    }

    /// <summary>
    /// Единая форма тела успешного/частичного ответа обеих дверей: started с фактическими
    /// ID, id руководителя чата и исходом доставки (разрез §1: оркестратор и исход — часть
    /// ответа; reserved наружу не едут), partial — с теми же ID и полями stage/code/retryable.
    /// Отказ (Ok=false) — null: дверь возвращает его по-своему (MCP — content-ошибка,
    /// REST — 400 с error).
    /// </summary>
    public static object? ResponseBody(StartResult outcome) => outcome.Status switch
    {
        "started" => new
        {
            status = "started",
            chatId = outcome.ChatId,
            epicId = outcome.EpicId,
            deduplicated = outcome.Deduplicated,
            orchestratorPersonaId = outcome.OrchestratorPersonaId,
            dispatch = outcome.DispatchOutcome,
        },
        "partial" => new
        {
            status = "partial",
            chatId = outcome.ChatId,
            epicId = outcome.EpicId,
            stage = outcome.Stage,
            code = outcome.Code,
            retryable = outcome.Retryable,
            error = outcome.Error,
            // id руководителя — по фактическому чату (тот же принцип, что у chatId/epicId);
            // исход доставки в partial нет: доставка именно что не подтверждена
            orchestratorPersonaId = outcome.OrchestratorPersonaId,
        },
        _ => null,
    };

    // ─── Сага B2 (разрез §3): чат → эпик → инициатор ───

    // Per-key семафор: один чат/эпик/ход на ключ — параллельные вызовы одного брифа ждут,
    // затем находят факт и возвращают те же ID. Все шаги идемпотентны по фактам: рестарт на
    // любой границе находит существующий чат/эпик по reserved GUID и не создаёт дубль.
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _sagaLocks = new(StringComparer.Ordinal);

    // Пересборка-помощник повторного вызова: получатели брифа на момент вызова — caller-персона
    // (дом — проект чата-вызова) и lead (дом — целевой проект). Человек-актор — владелец
    // арендатора, проверки персоны не требует (правило «владелец» reader'а). Состав не зависит от
    // того, что уже создано: получателей существующего чата/эпика здесь нет (хвост ревью R-B2 п.2).
    private static List<NoteBriefReceiver> BuildReceivers(StartRequest request, string projectId, Persona lead) =>
    [
        new(request.CallerSession.ProjectId, request.CallerPersona?.Id),
        new(projectId, lead.Id),
    ];

    // Снимок уже записанной операции для повтора при недоступной заметке (хвост ревью R-B2 п.6):
    // ключ повтора строится по СОДЕРЖИМОМУ, живой заметки для повтора не нужно — достаточно
    // сохранённого снимка той же операции. Кандидат — запись того же проекта, названия,
    // пожелания маршрута и id заметки: другой текст (изменённая заметка) даёт другой ключ,
    // т.е. остаётся новым брифом, а не повтором. Несовпадение полей вызова с кандидатом —
    // это другой бриф: снимок чужой операции не подставляем, отказ как раньше.
    // Ничего нового этот путь не выносит: содержимое уже записано и никуда не копируется.
    private static NoteBrief? StoredNoteBrief(FeatureStartStore starts, string tenantId, string projectId,
        ContractData data)
    {
        var candidate = starts.All(tenantId)
            .Where(r => r.ProjectId == projectId
                && r.Snapshot.Title == data.Title
                && r.Snapshot.Brief.Kind == "note"
                && r.Snapshot.Brief.NoteId == data.NoteId
                && r.Snapshot.PreferredRoute == data.PreferredRoute)
            // Одна и та же заметка могла дать несколько операций (правку меняли между вызовами):
            // повтор относится к последней из них.
            .OrderByDescending(r => r.UpdatedAt)
            .FirstOrDefault();
        // Снимок до перехода на содержимое (B1) — заголовка заметки не писал: это не снимок
        // той же операции, повтор по нему не отдаём (хвост ревью R-B1 №3).
        if (candidate?.Snapshot.Brief is not { } brief || string.IsNullOrEmpty(brief.NoteTitle))
            return null;
        return new NoteBrief(brief.NoteId!, brief.NoteTitle, brief.NoteSource ?? "",
            brief.NoteUpdatedAt ?? "", brief.Text);
    }

    // ─── Статические гейты: чистые функции — юнит-тесты FeatureStartAccessTests без хоста ───

    // Нормализованные данные контракта: на входе сырые строки вызова, на выходе — то, что едет
    // в ключ и снимок. Поля без изменений строки — null/пустое.
    internal sealed record ContractData(string Title, string BriefKind, string BriefText, string? NoteId, string PreferredRoute);

    // Контракт (разрез §1): title 1–200, РОВНО один бриф, текст 1–50000, preferredRoute ≤2000.
    // Превышение — отказ, не молчаливое усечение. data — нормализованные поля для ключа и снимка.
    internal static string? ContractError(string? title, string? briefText, string? briefNoteId, string? preferredRoute,
        out ContractData data)
    {
        data = new ContractData("", "", "", null, "");
        if (string.IsNullOrWhiteSpace(title))
            return $"Название фичи обязательно ({InvalidBriefCode})";
        var cleanTitle = title.Trim();
        if (cleanTitle.Length > TitleLimit)
            return $"Название фичи длиннее {TitleLimit} символов — отказ, не усечение ({InvalidBriefCode})";

        var hasText = !string.IsNullOrWhiteSpace(briefText);
        var hasNote = !string.IsNullOrWhiteSpace(briefNoteId);
        if (hasText == hasNote)
            return $"Бриф — ровно один из briefText/briefNoteId: оба или ни одного нельзя ({InvalidBriefCode})";

        var kind = hasText ? "text" : "note";
        var text = hasText ? briefText!.Trim() : "";
        if (kind == "text" && text.Length == 0)
            return $"Бриф пуст ({InvalidBriefCode})";
        if (text.Length > BriefLimit)
            return $"Бриф длиннее {BriefLimit} символов — отказ, не усечение ({InvalidBriefCode})";

        var noteId = hasNote ? briefNoteId!.Trim() : null;
        var route = (preferredRoute ?? "").Trim();
        if (route.Length > RouteLimit)
            return $"Пожелание маршрута длиннее {RouteLimit} символов — отказ, не усечение ({InvalidBriefCode})";

        data = new ContractData(cleanTitle, kind, text, noteId, route);
        return null;
    }

    // Допуск вызывающего (разрез §2): персона обязательна; Coordinator или личный помощник
    // актора хода. Профиль доступа: ReadOnly закрывает инструмент списком; Custom с запретом
    // high-level или эквивалентных примитивов (tasks_create/chats_create/chats_send) — отказ,
    // иначе метод стал бы обходом Custom.
    internal static string? CallerAccessDenied(Persona? persona, string? actorUserId, string? userDefaultPersonaId)
    {
        if (persona is null)
            return StartFeatureNotACallerToolText;
        return CallerAccessDeniedPure(persona, actorUserId, userDefaultPersonaId);
    }

    // Чистая часть допуска (без «персона null»): для юнит-тестов.
    internal static string? CallerAccessDeniedPure(Persona persona, string? actorUserId, string? userDefaultPersonaId)
    {
        var disallowed = PersonaAccessPolicy.BuildExtraDisallowed(persona);
        if (disallowed?.Contains(HighLevelToolName, StringComparer.Ordinal) == true)
            return "Инструмент запрещён профилем доступа персоны (caller_not_allowed)";
        if (persona.Access == PersonaAccess.Custom && disallowed?.Any(d =>
                d.Equals("mcp__tasks__tasks_create", StringComparison.Ordinal)
                || d.Equals("mcp__wsp__chats_create", StringComparison.Ordinal)
                || d.Equals("mcp__wsp__chats_send", StringComparison.Ordinal)) == true)
            return "Метод создаёт задачи/чаты/ходы — запрет Custom-персоны на эквивалентные примитивы запрещает и его (caller_not_allowed)";
        var isCoordinator = persona.Specialty == PersonaSpecialty.Coordinator;
        var isAssistant = !string.IsNullOrEmpty(actorUserId)
            && !string.IsNullOrEmpty(userDefaultPersonaId)
            && userDefaultPersonaId == persona.Id;
        if (!isCoordinator && !isAssistant)
            return "Старт фичи — для руководителей (Coordinator) и личного помощника актора (caller_not_allowed)";
        return null;
    }

    // Руководитель нового чата (разрез §2): только живая видимая Coordinator-персона с tasks MCP;
    // сирота/не Coordinator/вне зоны/без tasks — project_orchestrator_missing. Без фолбэков.
    internal static string? LeadDenied(Persona? lead, bool visibleInProject, bool tasksMcpEnabled)
    {
        if (lead is null)
            return "У проекта нет руководителя: DefaultPersonaId не задан или персона не найдена";
        if (lead.Specialty != PersonaSpecialty.Coordinator)
            return $"Персона «{lead.Name}» не Coordinator — вести фичу она не может";
        if (!visibleInProject)
            return $"Персона «{lead.Name}» не видна в проекте";
        if (!tasksMcpEnabled)
            return $"У персоны «{lead.Name}» выключен сервер задач — вести фичу она не может";
        return null;
    }
}
