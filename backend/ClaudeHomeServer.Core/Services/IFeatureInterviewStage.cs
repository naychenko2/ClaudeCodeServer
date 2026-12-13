namespace ClaudeHomeServer.Services.Composition;

// S-IV (доработка после ревью 5a46e812, M1): узкий шов чтения «текущий этап фичи —
// интервью?» для контрибьютора директивы оркестратора (Services.Prompts). Знание о
// задачах живёт в вертикали Tasks — контрибьютору нужен только ответ да/нет по
// ключевому чату фичи. Образец — IFeatureChatLinks и швы конвейера фич ниже
// (FeatureOrchestrationSeams): настоящая реализация регистрируется в TasksSubsystem,
// при выключенной Tasks — честный no-op в CoreRegistration. Неймспейс Composition —
// разрешённый список Core (CoreAllowedNamespaces), правки сторожей не требует.
public interface IFeatureInterviewStage
{
    // true — у владельца есть interview-задача, не доведённая до Done, и привязанная
    // к ЭТОМУ чату (RecordInterviewStart ставит LinkedSessionId = ключевой чат фичи —
    // FeatureKeyChain.FirstLive).
    bool HasOpenInterview(string ownerId, string chatId);

    // true — у ЭТОГО открытого интервью этап требует список требований R1…Rn в результате
    // (флаг RequireRequirements шаблона, заморожен в подтверждённом маршруте и слепке задачи:
    // шаг 2A фичи «требования фичи и сходимость»). Предикат тот же, что у HasOpenInterview,
    // плюс Stage.RequireRequirements == true.
    bool InterviewRequiresRequirements(string ownerId, string chatId);
}

// IFeatureInterviewStage при выключенной подсистеме tasks (TaskManager не зарегистрирован):
// задач нет — этапа интервью нет, флаг требований не задан. Настоящая реализация —
// Services.Tasks.FeatureInterviewStage.
public sealed class NoFeatureInterviewStage : IFeatureInterviewStage
{
    public bool HasOpenInterview(string ownerId, string chatId) => false;
    public bool InterviewRequiresRequirements(string ownerId, string chatId) => false;
}