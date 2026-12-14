namespace ClaudeHomeServer.Services.Execution;

// Допуск к запуску опыта на офлайн-стенде: сначала границы (StandBoundary), потом
// эксклюзивная аренда ресурса (StandLeaseBook). «Отказ проверки закрывает запуск» —
// при нарушенной границе ресурс не занимается вовсе: иначе неудачный опыт держал бы
// стенд занятым и мешал следующему.
public sealed record StandLaunchRequest(
    StandBoundaryInput Boundary,
    string Resource,
    string Owner);

public sealed record StandLaunchDecision(
    bool Started,
    string? RefusalCode,
    string? Refusal,
    StandLease? Lease,
    IReadOnlyList<StandBoundaryIssue> Issues);

public static class StandLaunch
{
    public const string BoundaryRefused = "boundary_refused";
    public const string StandBusy = "stand_busy";

    public static StandLaunchDecision TryOpen(StandLaunchRequest request, StandLeaseBook leases)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(leases);

        var boundary = StandBoundary.Check(request.Boundary);
        if (!boundary.Allowed)
            return new StandLaunchDecision(
                false, BoundaryRefused,
                "Границы стенда не подтверждены — запуск закрыт",
                null, boundary.Issues);

        var attempt = leases.TryAcquire(request.Resource, request.Owner);
        if (!attempt.IsGranted)
            return new StandLaunchDecision(
                false, StandBusy,
                $"Стенд занят: ресурс держит «{attempt.Holder}»",
                null, boundary.Issues);

        return new StandLaunchDecision(true, null, null, attempt.Lease, boundary.Issues);
    }
}
