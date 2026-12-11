using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services;

// S2 (разрез ccd87797): предикат цикла сдачи доклада step/rework и окно восстановления —
// единый источник правды для живого пути (TaskExecutionService.WriteDelegatorReportCardAsync)
// и префильтра сторожа фичи (FeatureWatchService.ReconcileCompletionReportsAsync): вертикаль
// Tasks не видит Main, поэтому предикат живёт в Core.
//
// Дедуп карточки доклада в пределах ОДНОГО цикла сдачи задачи: это реплика-доклад именно
// этой задачи (DelegationTaskId) и она не старше момента закрытия (Timestamp >= CompletedAt,
// округлённого ВНИЗ до мс — Timestamp пишется в мс). Переоткрытие из Done сбрасывает
// CompletedAt и начинает новый цикл → новая карточка разрешена. CompletedAt нет (история до
// поля, тесты, задача закрыта мимо TaskManager) — дедупим по id задачи: карточка пишется
// только при завершении, второй такой же в ленте смысла не имеет.
public static class CompletionCardCycle
{
    // Окно свежести восстановления карточки сдачи — то же окно, что у оклика
    // (TaskExecutionService.NudgeWindow): давно закрытая задача сверкой не воскрешается.
    public static readonly TimeSpan RecoveryWindow = TimeSpan.FromHours(24);

    // Кандидат восстановления (S2): Done, роль step|rework, исполнитель запускался
    // (ClaudeStartedAt), CompletedAt в пределах RecoveryWindow. Владелец обязателен —
    // резолвер адресата его читает.
    public static bool IsRecoveryCandidate(TaskItem task, DateTime nowUtc) =>
        task.OwnerId is not null
        && task.Status == TaskItemStatus.Done
        && task.Role is TaskRoles.Step or TaskRoles.Rework
        && task.ClaudeStartedAt is not null
        && task.CompletedAt is { } completedAt
        && nowUtc - completedAt <= RecoveryWindow;

    public static bool IsCardOfCycle(StoredMessage stored, TaskItem task)
    {
        string? delegationTaskId;
        long? timestamp;
        switch (stored)
        {
            case StoredTextMessage text:
                delegationTaskId = text.DelegationTaskId;
                timestamp = text.Timestamp;
                break;
            case StoredUserMessage user:
                delegationTaskId = user.DelegationTaskId;
                timestamp = user.Timestamp;
                break;
            default:
                return false;
        }
        if (delegationTaskId != task.Id) return false;
        if (task.CompletedAt is { } completedAt)
        {
            if (timestamp is not long ts) return false;
            if (ts < ToUnixMillisecondsFloor(completedAt)) return false;
        }
        return true;
    }

    // Unix-мс момента, округлённые ВНИЗ до миллисекунды: ровно та гранулярность, в которой
    // Timestamp сообщений попадает в историю (DateTimeOffset.ToUnixTimeMilliseconds).
    // ЦЕЛОЧИСЛЕННОЕ ДЕЛЕНИЕ на TicksPerMillisecond — округление вниз до мс (для дат после
    // 1970). В исходной версии S1 (TaskExecutionService) здесь стояло `ticks - ticks %
    // TicksPerMillisecond` — результат в ТИКАХ, а не в мс: сравнение с Timestamp (мс) всегда
    // давало «карточка старше CompletedAt», и дедуп цикла не срабатывал для задач с
    // CompletedAt (тесты S1 поля не ставили — дефект не краснел). Исправлено при переносе
    // предиката в Core (S2): сравнение единиц измерения должно сходиться.
    private static long ToUnixMillisecondsFloor(DateTime at)
    {
        var utc = at.Kind switch
        {
            DateTimeKind.Utc => at,
            DateTimeKind.Local => at.ToUniversalTime(),
            _ => DateTime.SpecifyKind(at, DateTimeKind.Utc),
        };
        var ticks = utc.Ticks - DateTime.UnixEpoch.Ticks;
        return ticks / TimeSpan.TicksPerMillisecond;
    }
}