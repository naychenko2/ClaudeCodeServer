using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Composition;

// S-IVS: штатный старт этапа интервью вне штаба. Этап interview из route.Stages обычной
// фичи стартует в живом ключевом чате после ConfirmWorkflow (ручного/авто, с FeatureStartStore
// и без): обработчик сигнала FeatureStartContinuationService и TeamEnableService (режим штаба)
// зовут TryStart — одно тело для обоих путей.
//
// Старт — по наличию этапа в маршруте, НЕ по Approval: маршрута нет или interview-этапа в нём
// нет — NotInRoute (фаст-трек и снятый маршрутом этап). Ключ — FeatureKeyChain.FirstLive
// (первое живое звено цепочки по живому справочнику сессий): живых звеньев нет —
// RecordInterviewStart не зовётся (null-ключ → бесхозная задача), исход NoLiveKeyChat.
// Исключения — внутри: сигнал не смеет ронять путь подтверждения.
//
// Класс public ради DI: публичный конструктор FeatureStartContinuationService не может
// принимать internal-тип (CS0051, а CI гоняет -warnaserror). Поверхность — internal.
public sealed class FeatureInterviewStarter
{
    private readonly TaskManager _tasks;
    private readonly ISessionDirectory _sessions;
    private readonly ILogger<FeatureInterviewStarter> _log;

    public FeatureInterviewStarter(TaskManager tasks, ISessionDirectory sessions,
        ILogger<FeatureInterviewStarter> log)
    {
        _tasks = tasks;
        _sessions = sessions;
        _log = log;
    }

    // Старт этапа интервью. Идемпотентен: RecordInterviewStart идемпотентен маркером
    // эпика+этапа под замком — два сигнала или сигнал+включение штаба дают одну задачу
    // с тем же Id.
    internal FeatureInterviewStartResult TryStart(string epicId)
    {
        try
        {
            var epic = _tasks.GetById(epicId);
            if (epic is null || epic.Role != TaskRoles.Feature)
                return new FeatureInterviewStartResult(FeatureInterviewStartOutcome.NotInRoute);
            var route = epic.Workflow;
            var stage = route?.Stages.FirstOrDefault(s => s.Role == TaskRoles.Interview);
            if (stage is null)
                return new FeatureInterviewStartResult(FeatureInterviewStartOutcome.NotInRoute);

            var keySessionId = FeatureKeyChain.FirstLive(
                FeatureKeyChain.Of(epic, _tasks.GetAll().Where(t => t.FeatureId == epicId).ToList()),
                _sessions, epic.OwnerId ?? "");
            if (keySessionId is null)
            {
                // Нет живого ключевого чата — RecordInterviewStart не зовём: null-ключ дал бы
                // бесхозную задачу (первое звено цепочки без справочника — не ключевой чат).
                _log.LogWarning("Фича {Epic}: живого ключевого чата в цепочке нет — "
                    + "interview-задача не создана", epicId);
                return new FeatureInterviewStartResult(FeatureInterviewStartOutcome.NoLiveKeyChat);
            }

            var task = _tasks.RecordInterviewStart(epicId, stage.Id, keySessionId);
            return new FeatureInterviewStartResult(FeatureInterviewStartOutcome.Started, task.Id);
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Фича {Epic}: interview-задача не создана (этап из маршрута)", epicId);
            return new FeatureInterviewStartResult(FeatureInterviewStartOutcome.Failed, Detail: ex.Message);
        }
    }
}

// Исход — internal record (публичные enum не расширяются): Started — задача создана или уже
// была (TaskId); NotInRoute — маршрута нет или interview-этапа в нём нет; NoLiveKeyChat —
// живых звеньев цепочки нет; Failed — исключение внутри (Detail).
internal enum FeatureInterviewStartOutcome
{
    Started,
    NotInRoute,
    NoLiveKeyChat,
    Failed,
}

internal sealed record FeatureInterviewStartResult(
    FeatureInterviewStartOutcome Outcome, string? TaskId = null, string? Detail = null)
{
    public bool IsStarted => Outcome == FeatureInterviewStartOutcome.Started;
}