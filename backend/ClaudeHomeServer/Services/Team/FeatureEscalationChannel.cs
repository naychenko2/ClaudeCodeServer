using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Composition;

namespace ClaudeHomeServer.Services.Team;

// Эскалация сторожа фичи (В2-W2, orchestrator-guard): реализация шва IFeatureEscalationChannel
// (Core) поверх ядра штаба. Публикация — через хук EscalationRaiser (TeamWaveService): карточка
// в ленту + уведомление с push — та же единая точка, что у карточек штаба («молчаливых пауз
// не бывает»). Гашение — тем же ядром ResolveEscalationAsync с CAS: сторож и кнопка человека
// соревнуются, выигравший CAS сделал дело, проигравший получил null. Хук FeatureStallHandler
// (действия кнопок — вертикаль Tasks) вешается при прогреве канала; без прогрева хук не вешан,
// и действие кнопки деградирует в лог при ответе человека.
public sealed class FeatureEscalationChannel : IFeatureEscalationChannel
{
    private readonly SessionManager _sessions;
    private readonly IFeatureStallActionHandler? _stallHandler;
    private readonly ILogger<FeatureEscalationChannel> _log;

    public FeatureEscalationChannel(SessionManager sessions, IServiceProvider services,
        ILogger<FeatureEscalationChannel> log)
    {
        _sessions = sessions;
        _stallHandler = services.GetService<IFeatureStallActionHandler>();
        _log = log;
        // Прогрев канала вешает хук: TeamDecisionService читает его при ответе человека.
        sessions.TeamHandlers.FeatureStallHandler = _stallHandler;
        // Доработка B2 (ревью 0c86cb0d, пункт 1): тот же прогрев вешает сброс бюджета
        // пробуждений при переключении режима штаба — читает TeamEnableService.
        sessions.TeamHandlers.WakeBudget = services.GetService<IFeatureWakeBudget>();
    }

    public async Task<bool> PublishAsync(string sessionId, TeamEscalation card)
    {
        var session = _sessions.GetById(sessionId);
        if (session is null) return false;
        var raise = _sessions.TeamHandlers.EscalationRaiser;
        if (raise is null)
        {
            _log.LogWarning("FeatureEscalationChannel: хук EscalationRaiser не вешан — публикация не удалась");
            return false;
        }
        try
        {
            await raise(session, card);
            return true;
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Публикация карточки FeatureStalled в чат {SessionId} не удалась", sessionId);
            return false;
        }
    }

    public async Task<bool> ResolveByIdAsync(string sessionId, string escalationId, string note)
    {
        var resolved = await _sessions.ResolveEscalationAsync(sessionId, escalationId, "resolvedByStaff", note);
        if (resolved is null) return false;
        // Подпись «Снят штабом: …» в ленте — тем же broadcast'ом, что и у гашения блокера
        // по факту (TeamDecisionService.TryResolveBlockerByFactAsync); фронт (В2-W2F) гасит
        // карточку по этому сообщению.
        await _sessions.BroadcastAsync(sessionId, new TeamEscalationMessage(escalationId,
            resolved.Kind.ToWireToken(), resolved.Title, resolved.Details, resolved.Actions,
            resolved.TaskId, resolved.Wave, Resolved: true, ChosenActionId: "resolvedByStaff",
            resolved.PersonaId, ResolutionNote: note, TaskTitle: resolved.TaskTitle));
        return true;
    }
}
