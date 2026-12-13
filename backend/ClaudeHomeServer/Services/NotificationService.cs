using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services;

// Единый сервис для отправки уведомлений: сохраняет в NotificationStore + шлёт
// SignalR (in-app тост) + web push (опционально). Все существующие отправители
// (TaskSchedulerService, TaskExecutionService, DailyBriefingService,
//  SessionSummaryService, PersonaAutomationService) проходят через него.
public class NotificationService(
    NotificationStore store,
    ISessionBroadcaster broadcaster,
    PushService push,
    PersonaManager personas,
    ProjectManager projects,
    ILogger<NotificationService> log,
    // Реестр специальностей-данных (эпик 95956633, шаг 2): подпись специальности для
    // отображаемой роли в атрибуции. Optional — как у PersonasController: без реестра
    // известны только встроенные ключи каталога
    ISpecialtyRegistry? specialtyRegistry = null,
    // Хранилище картинок специальностей (дефект fd0a06fb): шов specialtyAvatar для
    // резолвера — атрибуция уведомлений считает унаследованную картинку специальности
    // картиной персоны. Вертикаль images — опционально (S2b-1): без подсистемы
    // фолбэк «инициалы» (PersonaHasAvatar=false), как раньше
    Images.SpecialtyAvatarStore? specialtyAvatars = null)
{
    private readonly Func<string, PersonaAvatar?>? _specialtyAvatar =
        SpecialtyAvatarSeam.FromStore(specialtyAvatars);
    // Создать уведомление, сохранить, разослать. Возвращает id созданного уведомления.
    public async Task<string> SendAsync(string userId, CreateNotificationRequest req, bool sendPush = false)
    {
        Enrich(userId, req);   // денормализация персоны/проекта — единая точка

        var item = await store.AddAsync(userId, req);

        var msg = new NotificationMessage(
            Title: item.Title,
            Body: item.Body,
            Url: item.Url,
            Kind: item.Kind,
            NotificationId: item.Id,
            NotifType: item.Type,
            ProjectId: item.ProjectId,
            TaskId: item.TaskId,
            Source: item.Source,
            Tag: item.Tag,
            PersonaId: item.PersonaId,
            PersonaName: item.PersonaName,
            PersonaRole: item.PersonaRole,
            PersonaColor: item.PersonaColor,
            PersonaHasAvatar: item.PersonaHasAvatar,
            ProjectName: item.ProjectName,
            Sticky: item.Sticky) { SessionId = item.SessionId ?? "" };

        // In-app тост (SignalR)
        await broadcaster.ToOwner(userId, msg);

        // Web push (опционально — для важных: напоминания, завершение задачи)
        if (sendPush)
            await push.SendToUserAsync(userId, msg);

        log.LogDebug("Уведомление {Id} «{Title}» отправлено пользователю {UserId}",
            item.Id, item.Title, userId);
        return item.Id;
    }

    // Отправить уже сформированное NotificationMessage (совместимость со старыми отправителями).
    // Сохраняет в сторадж + SignalR. sendPush — отправить также web push.
    public async Task SendNotificationMessageAsync(string userId, NotificationMessage msg, bool sendPush = false)
    {
        await SendAsync(userId, new CreateNotificationRequest
        {
            Kind = msg.Kind,
            Type = msg.NotifType ?? "",
            Title = msg.Title,
            Body = msg.Body,
            Url = msg.Url,
            ProjectId = msg.ProjectId,
            // SessionId базы — непустая строка по умолчанию; в сторе поле опциональное
            SessionId = string.IsNullOrEmpty(msg.SessionId) ? null : msg.SessionId,
            TaskId = msg.TaskId,
            Source = msg.Source,
            Tag = msg.Tag,
            Sticky = msg.Sticky,
        }, sendPush);
    }

    // Удобный метод для напоминаний задач
    public async Task SendTaskReminderAsync(string userId, string taskId, string title,
        string dueText, string? projectId, string url)
    {
        await SendAsync(userId, new CreateNotificationRequest
        {
            Kind = "reminder",
            Type = "task_reminder",
            Title = "Напоминание о задаче",
            Body = $"{title} — срок {dueText}",
            Url = url,
            TaskId = taskId,
            ProjectId = projectId,
            Source = projectId is null ? null : $"Проект",
            Tag = "Напоминание",
        }, sendPush: true);
    }

    // Для событий Claude-исполнителя
    public async Task SendExecutionEventAsync(string userId, string sessionId,
        string title, string body, string? projectId, string? taskId,
        string type, string tag, string url)
    {
        await SendAsync(userId, new CreateNotificationRequest
        {
            Kind = "claude",
            Type = type,
            Title = title,
            Body = body,
            Url = url,
            SessionId = sessionId,
            TaskId = taskId,
            ProjectId = projectId,
            Source = projectId is null ? "AI" : $"Проект",
            Tag = tag,
        }, sendPush: true);
    }

    // Для системных событий (дайджест, саммари)
    public async Task SendSystemEventAsync(string userId, string title, string body,
        string kind, string type, string url, string? tag, bool sendPush = false)
    {
        await SendAsync(userId, new CreateNotificationRequest
        {
            Kind = kind,
            Type = type,
            Title = title,
            Body = body,
            Url = url,
            Tag = tag,
        }, sendPush: sendPush);
    }

    // Для ответов персон
    public async Task SendPersonaReplyAsync(string userId, string sessionId,
        string personaId, string summary, string url)
    {
        await SendAsync(userId, new CreateNotificationRequest
        {
            Kind = "claude",
            Type = "persona_reply",
            Title = "Новое сообщение",   // имя персоны денормализуется и идёт мета-строкой
            Body = summary,
            Url = url,
            SessionId = sessionId,
            PersonaId = personaId,
            Tag = "Персона",
        }, sendPush: true);
    }

    // Денормализация персоны/проекта: отправители шлют только id, здесь подставляем
    // имя/роль/аватар персоны и имя проекта. Best-effort — не роняет рассылку.
    private void Enrich(string userId, CreateNotificationRequest req)
    {
        try
        {
            if (!string.IsNullOrEmpty(req.PersonaId) && string.IsNullOrEmpty(req.PersonaName)
                && personas.Get(req.PersonaId, userId) is { } p)
            {
                // Отображаемая роль/аватар (эпик 95956633, шаг 2): тот же PersonaDisplayResolver,
                // что у REST и MCP — тост, центр уведомлений и web-push показывают согласованные
                // значения; запись персоны не мутируется (резолвер только читает)
                var display = PersonaDisplayResolver.Resolve(p, specialtyRegistry, _specialtyAvatar);
                req.PersonaName = p.Name;
                req.PersonaRole = display.Role;
                req.PersonaColor = display.Avatar.Color;
                req.PersonaHasAvatar = display.Avatar.Kind == Models.PersonaAvatarKind.Image
                    && !string.IsNullOrEmpty(display.Avatar.ImageFile);
            }

            if (!string.IsNullOrEmpty(req.ProjectId) && string.IsNullOrEmpty(req.ProjectName)
                && projects.GetById(req.ProjectId) is { } proj)
            {
                req.ProjectName = proj.Name;
            }
        }
        catch (Exception ex)
        {
            log.LogDebug(ex, "Денормализация уведомления (persona={PersonaId}, project={ProjectId})",
                req.PersonaId, req.ProjectId);
        }
    }
}
