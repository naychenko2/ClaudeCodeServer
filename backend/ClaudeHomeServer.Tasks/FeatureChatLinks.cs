using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks.Projector;

namespace ClaudeHomeServer.Services.Tasks;

// Реализация шва IFeatureChatLinks (живёт в вертикали Tasks, регистрируется вместе с TaskManager):
// привязку чата считает то же правило, что передняя дверь (FeatureChatBinding.BoundFeatures:
// членство FeatureChatMembership ∪ легаси-ось SourceSessionId дочерних задач) — по задачам
// владельца и машинному снимку его сессий (правилу нужны все чаты, приватные тоже). Два разных
// правила дали бы чат, который дверь считает привязанным, а обратное направление — свободным.
public sealed class FeatureChatLinks(
    ISessionDirectory sessions, TaskManager tasks, FeatureStartStore? starts = null) : IFeatureChatLinks
{
    public bool IsBoundToFeature(string ownerId, string chatId)
    {
        var snapshot = Snapshot(ownerId);
        return FeatureChatBinding.BoundFeatures(tasks.GetByOwner(ownerId).ToList(), snapshot, chatId).Count > 0;
    }

    // Б1: ключевой чат для ОТОБРАЖЕНИЯ имени. Источник правила — FeatureProjector (KeyChatOf):
    // явный чат старта при подтверждённой паре, иначе единственное живое звено цепочки, и только
    // если чат однозначен (ровно одна фича). Карту чатов старта даёт FeatureStartStore; без него
    // (прямая сборка) правило работает по цепочке — как у докладов.
    public string? KeyFeatureIdOf(string ownerId, string chatId)
    {
        var owner = tasks.GetByOwner(ownerId).ToList();
        var snapshot = Snapshot(ownerId);
        // Общий/неоднозначный чат ключевым для имени не считается — защитный случай (Б1).
        if (!FeatureChatMembership.Build(owner, snapshot).TryGetValue(chatId, out var features)
            || features.Count != 1)
            return null;
        var featureId = features.First();
        if (owner.FirstOrDefault(t => t.Id == featureId && t.Role == TaskRoles.Feature) is not { } epic)
            return null;
        var startChats = starts is null ? null : FeatureProjector.ConfirmedStartChats(starts.All(ownerId));
        var binding = FeatureProjector.KeyChatOf(epic, owner, snapshot, startChats);
        return binding is not null && string.Equals(binding.ChatId, chatId, StringComparison.Ordinal)
            ? featureId
            : null;
    }

    // Ф3 (гейт координатора фичи): чат — первое живое звено цепочки FeatureKeyChain хотя бы
    // одного эпика владельца со статусом не Done. Правило то же, что у докладов
    // (TaskExecutionService.ResolveFeatureKeyChat), а не KeyChatOf для имени (Б1): гейту
    // не нужна однозначность чата, ему достаточно «эту цепочку ведёт этот чат».
    public bool IsFeatureCoordinatorChat(string ownerId, string chatId)
    {
        var owner = tasks.GetByOwner(ownerId).ToList();
        foreach (var epic in owner.Where(t => t.Role == TaskRoles.Feature && t.Status != TaskItemStatus.Done))
        {
            var featureTasks = owner.Where(t => t.FeatureId == epic.Id).ToList();
            var key = FeatureKeyChain.FirstLive(FeatureKeyChain.Of(epic, featureTasks), sessions, ownerId);
            if (string.Equals(key, chatId, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    private List<FeatureIndexSession> Snapshot(string ownerId) =>
        sessions.GetAll()
            .Where(s => sessions.ResolveOwnerId(s) == ownerId)
            .Select(s => new FeatureIndexSession(s.Id, s.TaskId, s.ProjectId, s.IsArchived, s.Model, s.PersonaId,
                s.Status is SessionStatus.Starting or SessionStatus.Working or SessionStatus.Waiting))
            .ToList();
}
