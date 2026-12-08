using System.Collections.Concurrent;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Team;

// Единая точка чтения стадии штаба (ADR-043 §2, шаг C1a). Легаси-штаб (FeatureId == null,
// B1) читает сохранённый Stage как раньше; штаб-фича — стадия есть проекция из сырых фактов
// (разговорная фаза, открытые решающие карточки, планирование, задачи фичи), её считает
// TeamStageProjection.Of от ФАКТИЧЕСКОЙ фазы (Phase), а не от записанной стадии.
//
// Теневой режим: проекция докладывается рядом с сохранённым Stage — при расхождении лог
// (не чаще одного раза на связку) и счётчик. Поведение НЕ меняется: из продакшн-кода
// читатель ещё не вызывается — переключение читателей C1b1/C1b2, удаление полей C1c.
internal static class TeamStageReader
{
    // Текущая стадия чата-штаба. Швы — те же источники, что у TeamStageProjection.ShadowCompare:
    // карточки и планирование — синхронные читатели, задачи — задачи, созданные чатом-штабом.
    internal static TeamImplementStage Read(string sessionId, SessionTeamImplement team,
        ITeamHistoryStore history, ITeamRunState run, TaskManager? tasks, ILogger log)
    {
        // Легаси-штаб: фичи нет — читаем сохранённый Stage, швы не трогаем.
        if (team.FeatureId is null) return team.Stage;

        // Штаб-фича: стадия — проекция от фактической фазы. Phase — источник правды
        // (ADR-043 §2), Stage в этой ветке — только объект теневой сверки.
        // Чтение стадии не роняет ход (хвост C1a, п.10): сбой шва — лог и откат к
        // сохранённой стадии, тот же приём, что у TeamStageProjection.ShadowCore.
        try
        {
            var projected = TeamStageProjection.Of(
                ToConversationPhase(team.Phase),
                history.GetOpenTeamEscalationsSync(sessionId),
                run.IsPlanningInFlight(sessionId),
                tasks?.GetBySourceSession(sessionId) ?? []);

            LogDivergence(sessionId, team.Stage, projected, log);
            return projected;
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Чтение стадии (C1b1, ADR-043 §2): сбой шва в чате {SessionId} — ход продолжается, откат к сохранённой стадии",
                sessionId);
            return team.Stage;
        }
    }

    // Чтение волны (C1b2, ADR-043 §2): номер текущей волны, плановое число, открытость и
    // закрытость — из step-задач фичи (граф `after` → ComputeWaveLevels), та же арифметика,
    // что у TeamWaveService.WaveView (номер для UI совпадает). Снимок считается в момент
    // события и в полях сессии не кэшируется.
    //
    // Ветки:
    // — легаси-штаб (FeatureId null): сохранённые волновые поля (их ещё не удаляли — C1c);
    // — штаб-фича без step-задач (волна не роздана или задачи отменены): номер и плановое
    //   число — сохранённые поля (та же ветка, что у WaveView), открытость — по сохранённым
    //   полям, закрытость — false: пустой набор уровней не подтверждает закрытие (c2);
    // — штаб-фича со step-задачами: всё вычислено из задач.
    internal sealed record WaveRead(
        int WaveNumber,
        int PlannedWaves,
        bool HasOpenWave,
        bool AllClosed,
        DateTime? LastActivityAt);

    internal static WaveRead ReadWave(string sessionId, SessionTeamImplement team, TaskManager? tasks)
    {
        // Легаси-штаб: фичи нет — сохранённые волновые поля.
        if (team.FeatureId is null) return LegacyWave(team);

        var steps = (tasks?.GetBySourceSession(sessionId) ?? [])
            .Where(t => t.Role == TaskRoles.Step && t.FeatureId == team.FeatureId)
            .ToList();
        // Step-задач нет: номер/плановое число/открытость — сохранённые поля (ветка WaveView),
        // закрытость — false: пустой набор уровней не подтверждает закрытие (c2).
        if (steps.Count == 0)
            return new WaveRead(team.WaveNumber, team.PlannedWaves,
                team.WaveNumber > 0 && team.ClosedWave < team.WaveNumber,
                false, team.WaveActivityAt);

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

    // Легаси-ветка снимка: все поля — сохранённые (волновые поля живут до C1c).
    private static WaveRead LegacyWave(SessionTeamImplement team) =>
        new(team.WaveNumber, team.PlannedWaves,
            team.WaveNumber > 0 && team.ClosedWave < team.WaveNumber,
            team.PlannedWaves > 0 && team.ClosedWave >= team.PlannedWaves,
            team.WaveActivityAt);

    // Число расхождений теневого режима по чату (для теста и диагностики).
    internal static long DivergenceCount(string sessionId) =>
        _divergences.TryGetValue(sessionId, out var cell) ? Interlocked.Read(ref cell.Count) : 0;

    // Расхождение проекции с сохранённой стадией: лог (не чаще одного раза на связку
    // «чат, записанная стадия, проекция») и счётчик — считает КАЖДОЕ расхождение.
    // Тот же паттерн, что у TeamStageProjection (шаг A2).
    private static void LogDivergence(string sessionId, TeamImplementStage written,
        TeamImplementStage projected, ILogger log)
    {
        if (projected == written) return;
        var cell = _divergences.GetOrAdd(sessionId, _ => new DivergenceCell());
        Interlocked.Increment(ref cell.Count);
        if (_logged.TryAdd((sessionId, written, projected), 0))
            log.LogWarning("Читатель стадии (C1a, ADR-043 §2): чат {SessionId} записал Stage={Written}, "
                + "проекция даёт {Projected} — расхождение учтено счётчиком (всего {Count})",
                sessionId, written.ToWireToken(), projected.ToWireToken(), DivergenceCount(sessionId));
    }

    // Разговорная фаза (Models, C1a) → фаза проекции (internal-enum шага A2): два enum
    // живут параллельно, пока C1c не удалит легаси-поле Stage.
    private static TeamStageProjection.TeamConversationPhase ToConversationPhase(TeamImplementPhase phase) =>
        phase switch
        {
            TeamImplementPhase.Interview => TeamStageProjection.TeamConversationPhase.Interview,
            TeamImplementPhase.Confirming => TeamStageProjection.TeamConversationPhase.Confirming,
            _ => TeamStageProjection.TeamConversationPhase.None,
        };

    private sealed class DivergenceCell
    {
        public long Count;
    }

    private static readonly ConcurrentDictionary<string, DivergenceCell> _divergences = new();

    // Дедуп лога: ключ (чат, записанная стадия, проекция).
    private static readonly ConcurrentDictionary<(string, TeamImplementStage, TeamImplementStage), byte> _logged = new();
}