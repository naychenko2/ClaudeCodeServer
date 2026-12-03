using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Projector;

namespace ClaudeHomeServer.Services.Composition;

// Б1 «Имя ключевого чата = название фичи»: сервис переименования фичи из её чата.
//
// Session.Name ключевого чата сервер не переписывает (никакой массовой перезаписи): имя для
// отображения отдаёт индекс (FeatureIndexRow.KeyChat, источник — TaskItem.Title эпика). Само
// переименование — ОДНА подтверждённая команда {chatId, featureId, expectedTitle, title}:
// меняется ровно одна запись эпика, после чего уходит штатное task_changed (как у правки
// задачи). expectedTitle — оптимистичная версия: при несовпадении с текущим названием
// запись не идёт (второй из двух одновременных переименований получает конфликт).
//
// Сервер повторно сверяет всё до записи: видимость чата, право записи в чат и эпик,
// привязку (чат — ключевой однозначный чат именно этой фичи) и исходное имя. Любой отказ —
// ноль изменений и ноль рассылок. Обычные чаты идут прежним путём (ChatSettings/ChatNaming).
public sealed class FeatureChatNaming(
    TaskManager tasks,
    SessionManager sessions,
    ProjectManager projects,
    ISessionBroadcaster broadcaster,
    FeatureProjector projectors,
    IProjectAccess? access = null,
    ILogger<FeatureChatNaming>? log = null)
{
    // Машинные коды отказов команды (контракт для Ф2): по коду фронт выбирает текст/поведение.
    public const string InvalidTitleCode = "invalid_feature_title";
    public const string NotBoundCode = "feature_chat_not_bound";
    public const string TitleConflictCode = "feature_title_conflict";

    // Потолок названия — тот же, что у старта фичи (FeatureStartService.TitleLimit): имя
    // ключевого чата и имя фичи из одного источника длины.
    public const int TitleLimit = FeatureStartService.TitleLimit;

    public sealed record RenameRequest(string? ChatId, string? ExpectedTitle, string? Title);

    public enum RenameOutcome { Renamed, NotFound, Forbidden, Conflict, Invalid }

    public sealed record RenameResult(
        RenameOutcome Outcome,
        string? Code = null,
        string? Error = null,
        TaskItem? Epic = null,
        FeatureKeyChatBinding? Binding = null);

    public async Task<RenameResult> RenameFromChatAsync(string callerUserId, string featureId, RenameRequest req)
    {
        var title = req.Title?.Trim() ?? "";
        if (title.Length == 0) return Invalid("Название фичи не может быть пустым");
        if (title.Length > TitleLimit) return Invalid($"Название фичи длиннее {TitleLimit} символов");
        var chatId = req.ChatId?.Trim() ?? "";
        if (chatId.Length == 0) return Invalid("Не указан чат, из которого пришла команда");
        var expectedTitle = req.ExpectedTitle ?? "";

        // Видимость и право записи в чат — тот же порядок и тот же отказ, что у DenyContentWrite:
        // невидимый/чужой приватный — 404, видимый без права — 403 project_scope.
        if (sessions.GetAccessible(chatId, callerUserId) is not { } found) return NotFoundChat();
        if (sessions.GetWithRight(chatId, callerUserId, ProjectRight.WriteContent) is null)
            return Forbidden();
        var ownerId = found.Scope.TenantOwnerId;

        // Эпик — только эпик этого же арендатора: чужой/удалённый для вызывающего неотличим от
        // несуществующего (для него это «фичи нет», как у GET /features/{id}).
        if (tasks.GetById(featureId) is not { } epic
            || epic.Role != TaskRoles.Feature || epic.OwnerId != ownerId)
            return NotFoundFeature();

        // Право записи в эпик — как у штатной правки задачи: WriteContent проекта; у личной —
        // владелец. Отказ — до любой записи.
        if (epic.ProjectId is { } projectId)
        {
            if (access?.Resolve(callerUserId, projectId, ProjectRight.WriteContent) is null)
                return Forbidden();
        }
        else if (epic.OwnerId != callerUserId)
        {
            return Forbidden();
        }

        // Привязка: командой переименовывается только ключевой однозначный чат этой фичи.
        // Тот же резолвер, что у индекса: чужой чат, общий неоднозначный (|M[chat]| ≠ 1),
        // удалённая/устаревшая связь — отказ без записи.
        var snapshot = FeatureChatDoor.Snapshot(sessions, ownerId);
        var binding = FeatureProjector.KeyChatOf(
            epic, tasks.GetByOwner(ownerId).ToList(), snapshot, projectors.StartChatsFor(ownerId));
        if (binding is null || !string.Equals(binding.ChatId, chatId, StringComparison.Ordinal))
            return new RenameResult(RenameOutcome.Conflict, NotBoundCode,
                "Этот чат не ключевой чат фичи (или чат общий): имя фичи меняется только из её " +
                "однозначного ключевого чата");

        // Конкурентность и запись — одной точкой TaskManager (проверка исходного имени и
        // запись под одним замком: один победитель, второй получает конфликт).
        var renamed = tasks.RenameFeatureFromChat(featureId, expectedTitle, title, ownerId);
        switch (renamed.Status)
        {
            case TaskManager.FeatureTitleRenameStatus.NotFound:
                return NotFoundFeature();
            case TaskManager.FeatureTitleRenameStatus.Conflict:
                return new RenameResult(RenameOutcome.Conflict, TitleConflictCode,
                    "Название фичи уже изменилось — обновите данные и повторите");
        }

        var updated = renamed.Epic!;
        await broadcaster.ToTaskBoard(updated.OwnerId!, updated.ProjectId,
            new TaskChangedMessage("updated", updated), sessions, projects);
        log?.LogInformation("Фича {FeatureId}: имя изменено из ключевого чата {ChatId}", updated.Id, chatId);
        // Привязка в ответе — с уже новым названием (источник имени — Title эпика).
        return new RenameResult(RenameOutcome.Renamed, Epic: updated, Binding: binding with { Title = updated.Title });
    }

    private static RenameResult Invalid(string error) => new(RenameOutcome.Invalid, InvalidTitleCode, error);
    private static RenameResult NotFoundChat() => new(RenameOutcome.NotFound, Error: "Чат не найден");
    private static RenameResult NotFoundFeature() => new(RenameOutcome.NotFound, Error: "Фича не найдена");
    private static RenameResult Forbidden() => new(RenameOutcome.Forbidden,
        ProjectScopeAttribute.ErrorCode, "Нет права на запись");
}
