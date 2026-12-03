namespace ClaudeHomeServer.Services;

// Шов IFeatureChatLinks при выключенной подсистеме tasks (TaskManager не зарегистрирован):
// задач нет — привязок нет. Настоящая реализация — Services.Tasks.FeatureChatLinks.
public sealed class NoFeatureChatLinks : IFeatureChatLinks
{
    public bool IsBoundToFeature(string ownerId, string chatId) => false;

    // Б1: без подсистемы задач ключевых привязок нет — старые входы переименования работают.
    public string? KeyFeatureIdOf(string ownerId, string chatId) => null;
}
