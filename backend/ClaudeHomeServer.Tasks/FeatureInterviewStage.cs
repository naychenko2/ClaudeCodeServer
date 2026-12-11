using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;

namespace ClaudeHomeServer.Services.Tasks;

// Реализация шва IFeatureInterviewStage (Core) для контрибьютора директивы оркестратора
// (Services.Prompts, S-IV доработка после ревью 5a46e812, M1): тот же предикат, что жил
// в контрибьюторе до доработки, — interview-задача не доведена до Done и привязана к
// ключевому чату фичи (RecordInterviewStart ставит LinkedSessionId = FeatureKeyChain.FirstLive).
public sealed class FeatureInterviewStage(TaskManager tasks) : IFeatureInterviewStage
{
    public bool HasOpenInterview(string ownerId, string chatId) =>
        tasks.GetAll().Any(t => t.Role == TaskRoles.Interview
            && t.Status != TaskItemStatus.Done
            && t.OwnerId == ownerId
            && t.LinkedSessionId == chatId);
}