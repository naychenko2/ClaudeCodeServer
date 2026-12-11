namespace ClaudeHomeServer.Models;

// Результат TakeReportReactionsPending (S2): задача + ИСХОДНАЯ причина пометки
// «реакция на доклад отложена». Take снимает поля с самой задачи, поэтому причина едет
// рядом: вызывающий группирует карточку по причинам и при сбое доставки восстанавливает
// пометки ПО ГРУППАМ (иначе awaiting_human превратится в feature_paused).
// Тип живёт в Core (Models): продюсер — вертикаль Tasks (TaskManager), консьюмер —
// root (TaskExecutionService.ResumeFeatureTurnsAfterHold), а root на подсистемные
// вертикали не ссылается (RootSubsystemBoundaryTests).
public sealed record ReportReactionTake(TaskItem Task, string Reason);