using System.Collections.Concurrent;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Team;

// Теневая проекция стадии штаба (ADR-043 §2, шаг A2). Стадия штаба — проекция, а не поле:
// считается из сырых фактов (фаза разговора, открытые решающие карточки, планирование,
// задачи фичи), а не из SessionTeamImplement.Stage.
//
// Теневой режим: проекция считается рядом с каждой записью Stage (после записи, до
// сохранения сессии), при расхождении — лог и счётчик. Поведение НЕ меняется: Stage не
// пишется, сессия проекцией не сохраняется. Переключение читателей на проекцию и удаление
// поля Stage — шаг C1, после нулевого расхождения теневого режима.
internal static class TeamStageProjection
{
    // Разговорная фаза (ADR-043 §2): Phase ∈ {None, Interview, Confirming}. Поле Phase у
    // SessionTeamImplement появится в C1; до тех пор теневой вызов выводит фазу из записанной
    // стадии (PhaseOf): правила 2 и 4 при этом тавтологичны, а реальный сигнал расхождения
    // дают правила 1, 3, 5–7 (карточки, планирование, задачи).
    internal enum TeamConversationPhase
    {
        None,
        Interview,
        Confirming,
    }

    // ADR-043 §2 — 7 исходов, порядок значителен (первое совпадение побеждает). Чистая
    // функция: ни состояния, ни ввода-вывода — два одновременных вызова считают одно и то же.
    internal static TeamImplementStage Of(
        TeamConversationPhase phase,
        IReadOnlyCollection<TeamEscalation> openDecisionCards,
        bool planningInFlight,
        IEnumerable<TaskItem> featureTasks)
    {
        // 1. Есть решающая открытая карточка → ждёт решения человека.
        if (openDecisionCards.Any(RequiresDecision)) return TeamImplementStage.AwaitingDecision;
        // 2. Разговорная фаза — интервью.
        if (phase == TeamConversationPhase.Interview) return TeamImplementStage.Interview;
        // 3. Планирование в полёте ИЛИ plan-задача фичи в работе.
        if (planningInFlight
            || featureTasks.Any(t => t.Role == TaskRoles.Plan && t.Status == TaskItemStatus.InProgress))
            return TeamImplementStage.Planning;
        // 4. Разговорная фаза — карточка плана ждёт «Запустить».
        if (phase == TeamConversationPhase.Confirming) return TeamImplementStage.Confirming;
        // 5. Есть step не Done → волна.
        if (featureTasks.Any(t => t.Role == TaskRoles.Step && t.Status != TaskItemStatus.Done))
            return TeamImplementStage.Wave;
        // 6. Есть review/qa/final не Done → проверка.
        if (featureTasks.Any(t => t.Role is TaskRoles.Review or TaskRoles.Qa or TaskRoles.Final
                && t.Status != TaskItemStatus.Done))
            return TeamImplementStage.Checking;
        // 7. Иначе — режим жив, ждёт новой вводной.
        return TeamImplementStage.Idle;
    }

    // «Решающая» карточка (ADR-043 §2: «не WaveAdded, не только блокер»): любая открытая
    // карточка, КРОМЕ информационной (WaveAdded — IsInformational, TeamEscalation.cs:67)
    // и кроме NeedsClarification: тупик в волне ведёт не в «ждёт решения», а в интервью
    // (TeamDecisionService.cs:484-487 — ни информационная карточка, ни тупик стадию в
    // AwaitingDecision не переводят). «Не только блокер» — состав не сводится к Blocker:
    // TaskFailed, PlanDeviation, CheckFailed, ProductDecision, WaveStalled,
    // WaveGate, Stopped, FeatureStalled — тоже решающие. (BudgetExhausted — легаси-вид
    // 12.12.2026, снят вместе с бюджетом; открытые карточки закрывает нормализация
    // истории, в проекцию не попадают.)
    internal static bool RequiresDecision(TeamEscalation card) =>
        !card.Kind.IsInformational() && card.Kind != TeamEscalationKind.NeedsClarification;

    // Фаза из записанной стадии — до появления поля Phase (ADR-043 §2, шаг C1).
    internal static TeamConversationPhase PhaseOf(TeamImplementStage stage) => stage switch
    {
        TeamImplementStage.Interview => TeamConversationPhase.Interview,
        TeamImplementStage.Confirming => TeamConversationPhase.Confirming,
        _ => TeamConversationPhase.None,
    };

    // Счётчик расхождений: по ключу фичи (чата) и на уровне файла (static), а не по
    // экземпляру сервиса — два одновременных вызова не должны потерять инкремент
    // (задача A2, «Конкурентность»). Значение в ячейке растёт только через Interlocked.
    private sealed class DivergenceCell
    {
        public long Count;
    }

    private static readonly ConcurrentDictionary<string, DivergenceCell> _divergences = new();

    // Дедуп лога: не чаще одного раза на расхождение — ключ (чат, записанная стадия,
    // проекция). Счётчик при этом считает КАЖДОЕ расхождение, а не первое.
    private static readonly ConcurrentDictionary<(string, TeamImplementStage, TeamImplementStage), byte> _logged = new();

    // Число расхождений теневого режима по чату (для теста гонки и диагностики).
    internal static long DivergenceCount(string sessionId) =>
        _divergences.TryGetValue(sessionId, out var cell) ? Interlocked.Read(ref cell.Count) : 0;

    // Точка вызова из сервисов: собирает входы проекции из швов (карточки и планирование —
    // синхронные читатели, см. TeamCoreSeams.cs:168/230) и зовёт ядро сравнения. Задачи
    // штаба — задачи, созданные чатом-штабом (SourceSessionId); до B1 (SessionTeamImplement
    // .FeatureId) у них нет Role, и правила 5–7 по ним не срабатывают — расхождение в логе
    // и есть сигнал, что проекция фичевой модели пока не совпадает со старой машиной стадий.
    internal static void ShadowCompare(string sessionId, TeamImplementStage written,
        ITeamHistoryStore history, ITeamRunState run, TaskManager? tasks, ILogger log) =>
        ShadowCore(sessionId, written,
            history.GetOpenTeamEscalationsSync(sessionId),
            run.IsPlanningInFlight(sessionId),
            tasks?.GetBySourceSession(sessionId) ?? [], log);

    // Ядро теневой проверки: проекция против записанной стадии. Поведение не меняется —
    // при расхождении только лог (один раз на связку) и счётчик. Исключение глотается с
    // логом: теневой режим не роняет ход.
    internal static void ShadowCore(string sessionId, TeamImplementStage written,
        IReadOnlyCollection<TeamEscalation> openDecisionCards, bool planningInFlight,
        IEnumerable<TaskItem> featureTasks, ILogger log)
    {
        try
        {
            var projected = Of(PhaseOf(written), openDecisionCards, planningInFlight, featureTasks);
            if (projected == written) return;
            var cell = _divergences.GetOrAdd(sessionId, _ => new DivergenceCell());
            Interlocked.Increment(ref cell.Count);
            if (_logged.TryAdd((sessionId, written, projected), 0))
                log.LogWarning("Теневая проекция стадии (A2, ADR-043 §2): чат {SessionId} записал Stage={Written}, "
                    + "проекция даёт {Projected} — расхождение учтено счётчиком (всего {Count})",
                    sessionId, written.ToWireToken(), projected.ToWireToken(), DivergenceCount(sessionId));
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Теневая проекция стадии (A2): сбой расчёта в чате {SessionId} — ход продолжается",
                sessionId);
        }
    }
}
