using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Team;

// Пробуждения штаба «Командной реализации» без прогресса (этап 4, шаг 2г-3з; переписан
// в фиче «Снять бюджетные лимиты», решение Андрея 12.12.2026 — docs/architecture/team-implement-mode.md).
// Бюджет итерации (прежний TeamBudgetService + TeamImplementBudget) снят ВООБЩЕ: квоты
// запусков исполнителей, волн и задач, списания/возврат запусков, карточка «Бюджет
// израсходован» и кнопка «Добавить бюджет» удалены. От петли «доклад → запуск → доклад»
// (Э4) осталась одна защита — серия платных пробуждений штаба агентом БЕЗ ПРОГРЕССА:
//
//   • TryConsumeTeamWakeup — любой платный ход чата-штаба, поднятый НЕ человеком (доклад-
//     блокер, chats_send из чата исполнения), считается против серии. Перед проверкой
//     порога снимается отпечаток продвижения step-задач фичи (id:статус:вердикт):
//     отпечаток изменился (статус шага сменился, шаг принят или возвращён) — серия
//     обнуляется и поколение растёт. Превышение длины серии НЕ останавливает практику:
//     отказ + карточка «координатор крутится без прогресса» (CoordinatorSpinning,
//     информационная — стадию и конвейер не двигает).
//   • RefundTeamWakeup — компенсация несостоявшегося пробуждения (ReportBlockerAsync
//     может упереться в TooDeep, а chats_send — в дубль/переполнение/занятость).
//     Возврат принимает ПОКОЛЕНИЕ списания: если между списанием и возвратом серия
//     обнулилась продвижением (новое поколение), поздний возврат НЕ трогает счётчик
//     новой серии — иначе ретрай «съел» бы честные вызовы идущей серии.
//
// Все блоки работают через шов _run.WithTeamState (транзакция над SessionTeamImplement)
// и публичный API ядра: GetById, BroadcastTeamImplementAsync, SaveSessions. Owning-
// паттерн (экземпляр создаётся в конструкторе SessionManager) разрывает цикл DI —
// как у TeamDecisionService.
//
// Лок штаба — на стороне SessionStore.WithTeamState: блокировка командой лежит в его
// словаре, и любой обход (прямая правка team.WakeupsUsed) обошёл бы сериализацию.
internal sealed class TeamWakeupService
{
    private readonly SessionManager _sessions;
    private readonly ITeamSessionDirectory _dir;
    private readonly ITeamRunState _run;
    private readonly ITeamHistoryStore _history;
    private readonly TeamStateService _state;
    private readonly ILogger<TeamWakeupService> _log;
    // Стор задач — отпечаток продвижения step-задач фичи. null (в тестах без стора) —
    // продвижение не отслеживается: серия накопительная, потолок её всё равно ограничивает.
    private readonly TaskManager? _tasks;

    internal TeamWakeupService(SessionManager sessions, ITeamSessionDirectory dir,
        ITeamRunState run, TeamStateService state, ILogger<TeamWakeupService> log,
        TaskManager? tasks = null)
    {
        _sessions = sessions;
        _dir = dir;
        _run = run;
        _history = sessions;
        _state = state;
        _log = log;
        _tasks = tasks;
    }

    // Гейт пробуждения штаба агентом (Э4). Возвращает: TeamMode — чат вообще штаб
    // (false — ограничение не наше дело, пропуск); Allowed — ход поднят; Reason — текст
    // отказа; Generation — поколение серии на момент списания (уходит в RefundTeamWakeup).
    public (bool TeamMode, bool Allowed, string? Reason, int Generation) TryConsumeTeamWakeup(string sessionId)
    {
        if (_sessions.GetById(sessionId) is not { TeamImplement: { } team } stab)
            return (false, true, null, 0);

        // Отпечаток продвижения снимается ДО транзакции: чтение стора задач под локом
        // состояния штаба не нужно (строгой согласованности не требуем — продвижение,
        // случившееся между снимком и транзакцией, поймается в следующий вызов).
        var progressKey = ComputeProgressKey(sessionId, team);

        string? reason = null;
        var res = _run.WithTeamState(sessionId, t =>
        {
            // Приоритет: Stopped — человек сам остановил практику, пробуждения не идут.
            if (t.Stopped)
            {
                reason = "практика остановлена человеком — команда не будит координатора, пока он не продолжит";
                return (Ok: false, Gen: t.WakeupGeneration);
            }
            // Сброс до проверки порога (порядок контракта): продвижение шагов обнуляет
            // серию и поднимает поколение — поздний возврат старой серии уже не сработает.
            if (progressKey != t.WakeupProgressKey)
            {
                t.WakeupsUsed = 0;
                t.WakeupGeneration++;
                t.WakeupProgressKey = progressKey;
            }
            if (t.WakeupsUsed >= t.MaxWakeups)
            {
                reason = $"координатор крутится без прогресса: {t.WakeupsUsed} пробуждений подряд, "
                       + $"а step-задачи фичи не двигались (серия {t.MaxWakeups})";
                return (Ok: false, Gen: t.WakeupGeneration);
            }
            t.WakeupsUsed++;
            return (Ok: true, Gen: t.WakeupGeneration);
        });
        var allowed = res.Ok;
        var generation = res.Gen;

        if (!allowed)
        {
            // Серия выбрана — карточка «координатор крутится без прогресса» ОДИН раз
            // (дедуп по открытой карточке): молчаливой остановки в режиме не бывает,
            // но и спама на каждый отказ не должно быть.
            if (reason is not null && !reason.StartsWith("практика остановлена", StringComparison.Ordinal))
                FireAndForget(RaiseCoordinatorSpinningAsync(stab.Id),
                    $"карточка «координатор крутится без прогресса» ({stab.Id})");
            return (true, false, reason, generation);
        }

        stab.UpdatedAt = DateTime.UtcNow;
        _dir.Persist();
        FireAndForget(_state.BroadcastTeamImplementAsync(stab.Id, stab),
            $"рассылка состояния режима после расхода пробуждения ({sessionId})");
        return (true, true, null, generation);
    }

    // Компенсация несостоявшегося пробуждения: вызывающая сторона (SessionMessagingService
    // при дубле/отказе, ReportBlockerAsync при TooDeep) возвращает серию. Поколение
    // списания обязательно: возврат СТАРОЙ серии после продвижения (сброс серии) отбрасывается.
    public void RefundTeamWakeup(string sessionId, int generation)
    {
        if (_sessions.GetById(sessionId) is not { TeamImplement: { } } stab) return;

        var refunded = _run.WithTeamState(sessionId, t =>
        {
            // Отклонять старое действие ДО записи: поколение не совпало — серию уже
            // обнулили продвижением, вычитать нельзя.
            if (t.WakeupGeneration != generation) return false;
            if (t.WakeupsUsed <= 0) return false;
            t.WakeupsUsed--;
            return true;
        }) is true;

        if (!refunded) return;
        stab.UpdatedAt = DateTime.UtcNow;
        _dir.Persist();
        FireAndForget(_state.BroadcastTeamImplementAsync(sessionId, stab),
            $"рассылка состояния режима после возврата пробуждения ({sessionId})");
    }

    // Сброс серии новой вводной итерации (ResetTeamIterationOnUserInput, ветка Idle
    // TeamDecisionService): поколение растёт — возвраты прошлой серии отбрасываются.
    internal void ResetSeries(SessionTeamImplement team)
    {
        team.WakeupsUsed = 0;
        team.WakeupGeneration++;
        team.WakeupProgressKey = null;
    }

    // Отпечаток продвижения step-задач фичи штаба: «id:статус:вердикт» по каждому шагу,
    // отсортированный по id. Любая смена статуса, принятие (verdict) или возврат меняют
    // отпечаток. null — отслеживать нечего (штаб без фичи или стора задач): серия
    // накопительная. Источник шагов — тот же, что у проекции стадии (TeamStageReader):
    // задачи, созданные чатом-штабом (SourceSessionId) с ролью step этой фичи.
    private string? ComputeProgressKey(string sessionId, SessionTeamImplement team)
    {
        if (team.FeatureId is not { } featureId || _tasks is null) return null;
        var steps = _tasks.GetBySourceSession(sessionId)
            .Where(t => t.Role == TaskRoles.Step && t.FeatureId == featureId)
            .OrderBy(t => t.Id, StringComparer.Ordinal)
            .ToList();
        if (steps.Count == 0) return null;
        return string.Join("|", steps.Select(t =>
            $"{t.Id}:{t.Status}:{t.Verification?.Verdict ?? ""}"));
    }

    // Карточка «Координатор крутится без прогресса»: информационная (IsInformational),
    // кнопок нет — серию обнуляет любое продвижение шагов или новая вводная. Через
    // EscalationRaiser, когда он есть: хук вдобавок шлёт уведомление и push.
    private async Task RaiseCoordinatorSpinningAsync(string stabId)
    {
        if (_sessions.GetById(stabId) is not { TeamImplement: { } team } stab) return;
        // Дедуп: одна открытая карточка — одна эскалация на серию. Карточка гаснет
        // сама? Нет — гасить нечем (кнопок нет), но серия обнуляется продвижением, и
        // следующий отказ не поднимет вторую карточку, пока первая открыта.
        if (_history.GetOpenTeamEscalationsSync(stabId)
                .Any(c => c.Kind == TeamEscalationKind.CoordinatorSpinning))
            return;

        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.CoordinatorSpinning,
            Title = TeamImplementPrompts.EscalationTitle(TeamEscalationKind.CoordinatorSpinning, ""),
            Details = "Серия пробуждений координатора исчерпана, а step-задачи фичи не двигались: "
                    + "исполнители будят штаб, но работа не продвигается. Практика НЕ остановлена — "
                    + "двиньте шаг (смените статус, примите или верните работу), и серия начнётся заново.",
            // Номер волны — из снимка step-задач (вычисляемое значение).
            Wave = TeamStageReader.ReadWave(stabId, team, _tasks).WaveNumber,
            Actions = [],
        };
        try
        {
            if (_sessions.TeamHandlers.EscalationRaiser is { } raise) await raise(stab, card);
            else await _history.PublishTeamEscalationAsync(stabId, card);
        }
        catch (Exception ex)
        {
            // Карточка — страховка, а не критичный путь: её провал не роняет отказ.
            _log.LogWarning(ex, "Карточка «координатор крутится без прогресса» ({SessionId}) не опубликована", stabId);
        }
    }

    // Для fire-and-forget задач: ошибку логируем, а не теряем молча. Копия приватного
    // хелпера SessionManager — у вертикали свой логгер.
    private static void FireAndForget(Task task, string context) =>
        task.ContinueWith(
            t => Console.Error.WriteLine($"[TeamWakeupService] {context}: {t.Exception?.GetBaseException().Message}"),
            TaskContinuationOptions.OnlyOnFaulted);
}