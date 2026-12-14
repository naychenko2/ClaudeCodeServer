namespace ClaudeHomeServer.Services;

// Машинные коды причин гашения доклада (Ф1 orchestrator-guard, S2): значения поля Reason
// записей report_suppressed в журнале фичи. Единый источник правды — коды пишут Main
// (TaskExecutionService) и читает вертикаль Tasks (FeatureWatchService группирует отложенные
// доклады по причинам, TaskManager фильтрует Take), поэтому класс живёт в Core.
// Вложенный TaskExecutionService.DelegatorReportSuppressReasons делегирует этим константам —
// код живого пути и его тесты сохраняют имя. Строки по месту не заводят: по ним ищут
// «почему оркестратор не проснулся».
public static class DelegatorReportReasonCodes
{
    // Вид записи журнала фичи (словарь FeatureJournalEntry.Kind): код причины едет полем Reason.
    public const string JournalKind = "report_suppressed";

    public const string NotDelegated = "not_delegated";
    public const string ParentDetached = "parent_detached";
    public const string NoTargetChat = "no_target_chat";
    public const string NoChatNoPersona = "no_chat_no_persona";
    public const string FeaturePaused = "feature_paused";
    // S2: эпик ждёт решения человека (AwaitingHumanSince) — карточка сдачи восстановлена,
    // но реакция отложена до снятия ожидания: пометку забирает шаг 0 будильника, снятие
    // паузы (ResumeFeatureTurnsAfterHold) берёт ТОЛЬКО feature_paused.
    public const string AwaitingHuman = "awaiting_human";
    public const string NoDelegatorPersona = "no_delegator_persona";
    public const string GroupWithoutDelegator = "group_without_delegator";
}