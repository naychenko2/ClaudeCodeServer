using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;

namespace ClaudeHomeServer.Filters;

/// <summary>
/// Анти-рекурсия делегирования: действие запрещено, если вызвавший его MCP-сервер работает
/// на делегированном ходу (ход пришёл в чат через chats_send из другой сессии, agentDepth >= 1).
/// Иначе агент, которого позвали из чата, мог бы писать в третьи чаты, удалять данные и
/// запускать новых исполнителей — и так по кругу.
///
/// Раньше этот запрет жил в СОСТАВЕ инструментов MCP-сервера (env TASKS_EXECUTE, срезание
/// секций chats/destructive). Состав входит в сигнатуру запуска CLI, поэтому чередование
/// обычного и делегированного хода перезапускало процесс со всеми MCP-серверами: незавершённые
/// вызовы падали «Stream closed», а инструменты то появлялись, то исчезали («No such tool
/// available»). Инвариант теперь такой: **состав инструментов MCP-сервера не зависит от хода**,
/// а ограничения проверяются здесь, по актуальному состоянию сессии-вызывателя.
///
/// Глубину берём не из заголовка (тот запекается в env процесса и протухает при
/// переиспользовании живого прогона), а у самой сессии — по её id.
/// </summary>
/// <param name="action">Что именно запрещено — попадает в текст отказа для модели.</param>
[AttributeUsage(AttributeTargets.Method)]
public sealed class DenyOnDelegatedTurnAttribute(string action) : Attribute, IActionFilter
{
    // Заголовок ставит общий api() каждого MCP-сервера: id сессии, в которой работает модель.
    // Форвардим на Core-константу: имя едет в спину (McpEndpoints), а фильтр остаётся в Main —
    // иначе перенос Llm в отдельный .csproj заставил бы тащить сюда весь стек атрибута.
    public const string CallerHeader = McpEndpoints.CallerSessionHeader;

    /// <summary>
    /// Запрещать ещё и на реакционном авто-ходу постановщика (доклад делегированной задачи,
    /// agentDepth = 0). Запуск задач этим флагом больше не закрыт — запрет мешал и пользы не
    /// давал; флаг остаётся для действий, где реакционный ход тратить деньги не должен.
    /// </summary>
    public bool AlsoWhenExecutorSuppressed { get; init; }

    /// <summary>
    /// Допустимая глубина хода: ход «делегированный» (и запрет действует) только когда
    /// глубина её ПРЕВЫШАЕТ. По умолчанию 0 — прежнее поведение (любой делегированный ход,
    /// depth >= 1, запрещён). Запуск исполнителя задачи ставит
    /// <c>McpEndpoints.RunExecutorAllowedDepth</c> (1): на глубине 1 запуск разрешён, на 2+
    /// анти-рекурсия. Остальные потребители атрибута свойство не трогают.
    /// </summary>
    public int AllowedDepth { get; init; }

    /// <summary>
    /// Разрешить на «липкой» части делегированности: текущий ход глубины 0, а делегированным
    /// чат держат только живые фоновые агенты прошлого делегированного хода (отчёт наверх).
    /// </summary>
    public bool AllowOnStickyRun { get; init; }

    /// <summary>
    /// Гейт состояний «Командной реализации» (TryConsumeTeamImplementRun) для действий
    /// запуска: Stopped, неподтверждённый план, ожидание решающей карточки. Квота запусков
    /// снята вместе с бюджетом итерации (фича «Снять бюджетные лимиты», 12.12.2026) —
    /// гейт теперь ЧИСТЫЙ: проверок состояний нет списаний, возвратов и квоты.
    /// </summary>
    public bool GateTeamRun { get; init; }

    // Цикл «До готово» (work-loop) больше НЕ имеет квоты запусков: квота дырявилась вместе
    // с двумя лимитами по 20 и заменена инкрементом Iteration на возврате waiting→working в
    // ContinueWorkLoopAsync (SessionManager.cs). Запуск из обычного чата с включённым циклом
    // по-прежнему запрещён на делегированном ходу (анти-рекурсия) — это держит
    // [DenyOnDelegatedTurn] без отдельного флага: чистый рабочий ход координатора и ход-реакция
    // на доклад запускают, ничего не сжигая.

    public void OnActionExecuting(ActionExecutingContext context)
    {
        var http = context.HttpContext;
        // REST-путь без заголовка — запрос не от нашего MCP (фронт, интеграция):
        // ограничение не наше дело, guard фейл-опенит (историческое поведение фильтра)
        var decision = DelegatedTurnGate.Decide(
            http.RequestServices.GetService<SessionManager>(),
            http.User.FindFirstValue(JwtRegisteredClaimNames.Sub),
            http.Request.Headers[CallerHeader].FirstOrDefault(),
            action, AlsoWhenExecutorSuppressed,
            allowedDepth: AllowedDepth, allowOnStickyRun: AllowOnStickyRun,
            gateTeamRun: GateTeamRun);
        if (decision.Allowed) return;

        context.Result = new ObjectResult(new { error = decision.DenyText })
            { StatusCode = StatusCodes.Status403Forbidden };
    }

    // Возвратов квот больше нет (квота запуска «Командной реализации» снята вместе
    // с бюджетом итерации, 12.12.2026): после действия нечего компенсировать.
    public void OnActionExecuted(ActionExecutedContext context) { }

    // Решение вынесено из фильтра, чтобы проверяться таблицей без HttpContext и DI
    internal static bool IsDelegated(TurnDelegationState turn) => turn.AgentDepth >= 1;

    internal static bool IsSuppressedExecutorTurn(TurnDelegationState turn, bool alsoWhenExecutorSuppressed) =>
        alsoWhenExecutorSuppressed && turn.ExecutorSuppressed;

    // Итоговое решение: запретить действие на этом ходу
    internal static bool ShouldDeny(TurnDelegationState turn, bool alsoWhenExecutorSuppressed) =>
        IsDelegated(turn) || IsSuppressedExecutorTurn(turn, alsoWhenExecutorSuppressed);
}

/// <summary>Решение гейта по одному действию: разрешено либо отказ с текстом.</summary>
internal sealed record DelegatedTurnGateDecision
{
    public required bool Allowed { get; init; }

    /// <summary>Текст отказа (тело 403 у REST / content-ошибка у http-тулсета); null при Allowed.</summary>
    public required string? DenyText { get; init; }

    public static DelegatedTurnGateDecision Pass { get; } = new() { Allowed = true, DenyText = null };
}

/// <summary>
/// Единая точка решения анти-рекурсии делегирования для ДВУХ путей вызова: MVC-фильтра
/// <c>[DenyOnDelegatedTurn]</c> (REST: UI и stdio-ветка отката) и http-тулсетов MCP
/// (ADR-012, фаза 2): MVC-атрибут на <c>McpTransportController</c> не применяется вовсе —
/// тулсет зовёт сервисы через DI в обход конвейера фильтров, поэтому проверка обязана жить
/// в самом тулсете, а тексты и порядок — здесь, чтобы пути не разошлись.
///
/// Семантика fail-open у путей разная и это осознанно: REST-запрос без заголовка — чужой
/// клиент (фронт, интеграция), ограничение не его касается; http-вызов без вызывателя —
/// аномалия (конфиг хода кладёт заголовок всегда), и пропуск стоил бы платного цикла
/// «доклад → запуск → доклад» — <paramref name="failOpenWhenUnknown"/>=false даёт отказ.
/// </summary>
internal static class DelegatedTurnGate
{
    public static DelegatedTurnGateDecision Decide(
        SessionManager? sessions, string? ownerId, string? callerSessionId,
        string action, bool alsoWhenExecutorSuppressed,
        bool failOpenWhenUnknown = true,
        int allowedDepth = 0,
        bool allowOnStickyRun = false,
        bool gateTeamRun = false)
    {
        if (string.IsNullOrEmpty(callerSessionId) || sessions is null || string.IsNullOrEmpty(ownerId))
            return failOpenWhenUnknown
                ? DelegatedTurnGateDecision.Pass
                : new DelegatedTurnGateDecision
                {
                    Allowed = false,
                    DenyText = $"{action} недоступно: вызов пришёл без сессии-вызывателя — "
                        + "отказ по построению.",
                };

        var turn = sessions.GetActiveTurnDelegation(callerSessionId, ownerId);
        // allowedDepth: допустимая глубина хода. По умолчанию 0 (прежнее поведение: любой
        // делегированный ход, depth >= 1, запрещён). Запуск исполнителя задачи передаёт
        // McpEndpoints.RunExecutorAllowedDepth (1): на глубине 1 запуск разрешён, на 2+ —
        // анти-рекурсия. Ход «делегированный» только когда глубина ПРЕВЫШАЕТ потолок.
        // allowOnStickyRun — действие разрешено, когда делегированность держится лишь живыми
        // фоновыми агентами прошлого делегированного хода, а текущий ход — глубины 0 (отчёт
        // наверх: человек или авто-ход вправе доложить постановщику). На самом делегированном
        // ходу — запрет, как раньше.
        var delegated = turn.AgentDepth > allowedDepth && !(allowOnStickyRun && turn.RunOnly);

        // Гейт состояний «Командной реализации» (TryConsumeTeamImplementRun) — ЧИСТЫЙ,
        // без квоты запусков (снимена вместе с бюджетом итерации, фича «Снять бюджетные
        // лимиты», 12.12.2026): на неделегированном ходу штаба проверка состояний
        // (Stopped, неподтверждённый план, ожидающее решение) обязательна для действий
        // запуска — иначе Э7-фикс (запуск до публикации плана) снова стал бы дырой.
        // Вердикт NotTeamMode = чат не штаб: решает прежний запрет.
        if (!delegated && gateTeamRun)
        {
            var (verdict, reason) = sessions.TryConsumeTeamImplementRun(callerSessionId, ownerId);
            if (verdict == SessionManager.TeamRunQuota.Exhausted)
                return Deny($"{action} недоступно: {reason}");
        }

        // Цикл «до готово» больше не имеет отдельной квоты: чистый рабочий ход координатора
        // в чате с циклом идёт без ограничений (лимит только на возвраты из ожидания, тот
        // живёт в ContinueWorkLoopAsync). Здесь остаются лишь два гейта: делегированный ход
        // и реакционный ход доклада — второй включают только действия с
        // alsoWhenExecutorSuppressed (запуск задач его больше не включает).
        // Исключение: ход-реакция на доклад (ExecutorSuppressed) в чате с АКТИВНЫМ циклом
        // — это единственная точка, где координатор принимает результат и запускает следующего
        // исполнителя, поэтому запрет режет саму суть цикла. Круг «запуск → доклад → продолжение»
        // уже оплачен инкрементом Iteration в ContinueWorkLoopAsync.

        if (!delegated)
        {
            if (!DenyOnDelegatedTurnAttribute.IsSuppressedExecutorTurn(turn, alsoWhenExecutorSuppressed))
                return DelegatedTurnGateDecision.Pass;
            // React turn on executor report: if the chat has an active work loop, allow —
            // the iteration counter in ContinueWorkLoopAsync already caps the number of returns.
            if (sessions.HasActiveWorkLoop(callerSessionId, ownerId))
                return DelegatedTurnGateDecision.Pass;
        }

        return Deny(delegated
            ? $"{action} недоступно на делегированном ходу: этот ход инициирован другим "
                + "чатом, и цепочка делегирования дальше не идёт. Верни результат тому, кто "
                + "тебя позвал — решение примет он или пользователь."
            : $"{action} недоступно на этом ходу: ты отвечаешь на доклад исполнителя, и "
                + "запуск новой сессии отсюда закольцевал бы «доклад → запуск → доклад». "
                + "Если запустить действительно нужно — попроси пользователя.");
    }

    private static DelegatedTurnGateDecision Deny(string text) =>
        new() { Allowed = false, DenyText = text };
}
