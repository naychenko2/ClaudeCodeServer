using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Team;

// Единая точка чтения стадии и волны штаб-чата (ADR-043 §2, шаги C1a/C1c, инвариант I5).
// Стадия и волна НЕ хранятся: стадия — проекция из сырых фактов (разговорная фаза, открытые
// решающие карточки, планирование, задачи фичи), её считает TeamStageProjection.Of; номер
// волны, плановое число, открытость и закрытость — из step-задач фичи (граф `after` →
// ComputeWaveLevels), та же арифметика, что у TeamWaveService.WaveView (номер для UI совпадает).
//
// Легаси-штаб (FeatureId == null, B1) — Idle до первой вводной: B1 ставит FeatureId на первой
// вводной (ResetTeamIterationOnUserInput), до этого проекция по фичевым фактам не считается.
// Снимок волны вычисляется в момент события и в полях сессии не кэшируется.
internal static class TeamStageReader
{
    // Текущая стадия чата-штаба. Швы — карточки и планирование синхронные читатели, задачи —
    // задачи, созданные чатом-штабом. log необязателен: точка без логгера (рассылка бейджа
    // фронту) не логирует сбой шва — бейдж важнее дельты.
    internal static TeamImplementStage Read(string sessionId, SessionTeamImplement team,
        ITeamHistoryStore history, ITeamRunState run, TaskManager? tasks, ILogger? log)
    {
        // Легаси-штаб: фичи нет — Idle до первой вводной (B1 её ставит).
        if (team.FeatureId is null) return TeamImplementStage.Idle;

        // Чтение стадии не роняет ход (хвост C1a, п.10): сбой шва — лог и Idle (режим жив,
        // ждёт новой вводной: пульс и сторож волн в Idle молчат, ложной эскалации нет).
        try
        {
            return TeamStageProjection.Of(
                ToConversationPhase(team.Phase),
                history.GetOpenTeamEscalationsSync(sessionId),
                run.IsPlanningInFlight(sessionId),
                tasks?.GetBySourceSession(sessionId) ?? []);
        }
        catch (Exception ex)
        {
            log?.LogWarning(ex, "Чтение стадии (C1c, ADR-043 §2): сбой шва в чате {SessionId} — " +
                "ход продолжается, стадия Idle", sessionId);
            return TeamImplementStage.Idle;
        }
    }

    // Чтение волны (C1b2/C1c, ADR-043 §2): номер текущей волны, плановое число, открытость
    // и закрытость — из step-задач фичи. Ветки:
    // — легаси-штаб (FeatureId null) либо фича без step-задач (волна не роздана или задачи
    //   отменены): вычисленного источника нет — нули; пустой набор уровней не подтверждает
    //   закрытие (c2): AllClosed=false;
    // — фича со step-задачами: всё вычислено из задач.
    internal sealed record WaveRead(
        int WaveNumber,
        int PlannedWaves,
        bool HasOpenWave,
        bool AllClosed,
        DateTime? LastActivityAt);

    // Пустой снимок: волн нет (легаси-штаб, фича без step-задач).
    private static readonly WaveRead EmptyWave = new(0, 0, false, false, null);

    internal static WaveRead ReadWave(string sessionId, SessionTeamImplement team, TaskManager? tasks)
    {
        if (team.FeatureId is not { } featureId) return EmptyWave;

        var steps = (tasks?.GetBySourceSession(sessionId) ?? [])
            .Where(t => t.Role == TaskRoles.Step && t.FeatureId == featureId)
            .ToList();
        // Step-задач нет: волна не роздана (или задачи отменены) — нули, закрытие не подтверждено.
        if (steps.Count == 0) return EmptyWave;

        var graph = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
        foreach (var s in steps) graph[s.StepRef ?? s.Id] = s.Stage?.After ?? [];
        var levels = TeamWaveService.ComputeWaveLevels(graph);
        int LevelOf(TaskItem t) => levels.TryGetValue(t.StepRef ?? t.Id, out var l) ? l : 1;
        var active = steps.Where(t => t.Status != TaskItemStatus.Done).ToList();
        // Текущая волна — минимальный уровень среди незакрытых; всё закрыто — максимальный
        // уровень (та же арифметика, что у WaveView: номер для UI совпадает).
        var wave = active.Count > 0 ? active.Min(LevelOf) : steps.Max(LevelOf);
        var waveTasks = steps.Where(t => LevelOf(t) == wave).ToList();
        return new WaveRead(
            wave,
            levels.Values.Distinct().Count(),
            active.Count > 0,
            steps.All(t => t.Status == TaskItemStatus.Done),
            waveTasks.Count > 0 ? waveTasks.Max(t => t.UpdatedAt) : null);
    }

    // Флаг требований фичи этапа интервью (шаг 2A фичи «требования фичи и сходимость»):
    // у фичи есть незакрытое interview-задача, а её слепок несёт RequireRequirements=true
    // (заморозка подтверждённого маршрута — BuildStageSnapshot копирует флаг из RouteStage,
    // шаблон на чтение слепка не влияет). Легаси-штаб без фичи, фича без interview-задачи
    // или записи до шага 2A (поля нет) — false: «по ситуации».
    internal static bool ReadRequirementsFlag(string? featureId, TaskManager? tasks)
    {
        if (featureId is null || tasks is null) return false;
        return tasks.GetAll().Any(t => t.FeatureId == featureId
            && t.Role == TaskRoles.Interview
            && t.Status != TaskItemStatus.Done
            && t.Stage?.RequireRequirements == true);
    }

    // Разговорная фаза (Models, C1a) → фаза проекции (internal-enum шага A2): два enum
    // живут параллельно — у проекции свой набор фаз (None/Interview/Confirming).
    private static TeamStageProjection.TeamConversationPhase ToConversationPhase(TeamImplementPhase phase) =>
        phase switch
        {
            TeamImplementPhase.Interview => TeamStageProjection.TeamConversationPhase.Interview,
            TeamImplementPhase.Confirming => TeamStageProjection.TeamConversationPhase.Confirming,
            _ => TeamStageProjection.TeamConversationPhase.None,
        };
}