using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
// AppendStoredOnceResult — контракт фасада (тип в сигнатуре public-члена SessionManager):
// ссылаться на него может любой тип Main (SessionCoreFacadeContracts).
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services;

/// <summary>
/// Durable-доставка карточки авто-выбора маршрута фичи (B2, разрез 6c51a42a §4): из pending-отчёта,
/// который TaskManager записал вместе с маршрутом, — одна карточка в чат-источник.
/// Живёт в Main, а не в вертикали Tasks: держит SessionManager (обратная связь Tasks → Main
/// запрещена), а TaskManager — его единственный писатель состояния отчёта.
///
/// Триггеры ровно те, что нужны инварианту «одна карточка переживает перезапуск»:
/// 1) сигнал <see cref="TaskManager.WorkflowReportPending"/> — запись маршрута только что случилась;
/// 2) стартовое восстановление — подъём pending (не доставлен / ось была выключена) и зависшего
///    sending прошлого процесса. Периодического ретрая нет: временный сбой возвращается в
///    pending и поднимается следующим сигналом или следующим стартом.
///
/// Порядок стартового восстановления — сначала Settle(sending → pending), потом claim (находка
/// ревью R-B1 к TaskManager.TryClaimWorkflowReport: он берёт только pending). Живой claim этого
/// процесса не сбрасывается: до этой ветки доходит только стартовое восстановление, а оно идёт
/// до первого claim'а этого процесса.
///
/// Одна карточка держится двумя замками: claim сериализован в TaskManager (ровно один
/// TryClaimWorkflowReport даёт true), запись — под общим _falPersistLock истории чата
/// (AppendStoredOnceAsync, дедуп по структурному featureId). Поэтому крах процесса ПОСЛЕ записи,
/// но до sent даёт Duplicate: вторая карточка не пишется, живой ленты нет, отчёт закрывается тем
/// же фактом записи.
///
/// Доставка — только в сохранённый чат-источник: существующий, того же владельца и того же
/// проекта (или оба вне проектов). Чужой/удалённый/не того проекта — терминальный skipped:
/// без карточки, без нового чата и без fallback в «ключевой чат фичи».
///
/// Ось владельца (feature-workflow-auto-confirm) читается через TaskManager.WorkflowAutoConfirmEnabled
/// — единственную точку чтения этой оси. OFF не занимает отчёт и не трогает pending: он живёт
/// в сторе и будет доставлен, когда ось включат. Зависшее sending прошлого процесса нормализуется
/// в pending и при OFF (TryClaimWorkflowReport берёт только pending): иначе оно не вернётся
/// в очередь никогда.
///
/// Исключения не выходят за пределы сервиса: они либо становятся состоянием отчёта (pending с
/// причиной — журнал повторов), либо логом. Карточка ничего не запускает: ни платного хода
/// оркестратора, ни нового чата.
/// </summary>
public sealed class FeatureWorkflowReportService(
    TaskManager tasks,
    SessionManager sessions,
    ILogger<FeatureWorkflowReportService> log) : IHostedService
{
    // Подписка один раз: повторный старт хоста не должен удваивать доставщика (тот же сторож,
    // что у ChildRouteRefusalNotifier); отписки у события TaskManager нет.
    private int _subscribed;

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Interlocked.Exchange(ref _subscribed, 1) == 0)
            tasks.WorkflowReportPending += OnReportPending;
        // Стартовое восстановление — фоново: оно читает диск чатов и не должно задерживать
        // старт хоста; само оно целиком exception-safe (наружу ничего не уходит).
        _ = RecoverPendingReportsAsync();
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    // Сигнал «маршрут и pending-отчёт записаны» — синхронный вызов из ConfirmWorkflow после
    // Flush: ронять родителя правки ошибкой доставки нельзя, поэтому здесь только запуск.
    private void OnReportPending(TaskItem epic) => _ = DeliverAsync(epic.Id);

    /// <summary>Стартовое восстановление: поднять всё, что этот процесс ещё не нёс — pending
    /// (не доставлен, поднят после временного сбоя, ось была выключена) и зависший sending
    /// прошлого процесса. Порядок — по фиче, сбой одной не снимает остальных.</summary>
    internal async Task RecoverPendingReportsAsync()
    {
        List<TaskItem> pending;
        try
        {
            pending = tasks.GetAll()
                .Where(t => t.Role == TaskRoles.Feature && t.WorkflowReport is { } r
                    && (r.State == FeatureWorkflowReportStates.Pending
                        || r.State == FeatureWorkflowReportStates.Sending))
                .ToList();
        }
        catch (Exception ex)
        {
            log.LogError(ex, "Отчёты маршрута фич: стартовое восстановление не прочиталось");
            return;
        }

        foreach (var epic in pending)
            await DeliverCoreAsync(epic.Id, fromStart: true);
    }

    /// <summary>Один проход доставки по одной фиче. Наружу исключение не выходит: оно либо
    /// становится состоянием отчёта (pending с причиной), либо логом.</summary>
    internal Task DeliverAsync(string featureId) => DeliverCoreAsync(featureId, fromStart: false);

    private async Task DeliverCoreAsync(string featureId, bool fromStart)
    {
        try
        {
            await DeliverInnerAsync(featureId, fromStart);
        }
        catch (Exception ex)
        {
            // Сюда доходит только непредусмотренное (сам сбой записи и каждый Settle —
            // со своими ветками выше). Отчёт возвращаем в очередь: он не «доставлен».
            log.LogError(ex, "Отчёт маршрута {Feature}: доставка не дошла", featureId);
            TrySettle(featureId, FeatureWorkflowReportStates.Pending, "сбой доставки");
        }
    }

    private async Task DeliverInnerAsync(string featureId, bool fromStart)
    {
        if (tasks.GetById(featureId) is not { } epic || epic.Role != TaskRoles.Feature
            || epic.WorkflowReport is not { } report) return;

        // Зависшее sending прошлого процесса — только на стартовом восстановлении: вернуть в
        // очередь ДО проверки оси (находка ревью R-B2: TryClaim берёт только pending, поэтому
        // при выключенной оси зависший sending не вернулся бы никогда). Живой claim этого
        // процесса не сбрасывается ничем: до этой ветки доходит только стартовое восстановление,
        // а оно идёт до первого claim'а этого процесса.
        if (fromStart && report.State == FeatureWorkflowReportStates.Sending)
            tasks.SettleWorkflowReport(featureId, FeatureWorkflowReportStates.Pending,
                "доставка прервана перезапуском процесса");

        // Ось владельца: OFF — не занимаем и не удаляем pending (зависшее sending уже возвращено
        // выше — в очереди не остаётся sending от мёртвого процесса).
        if (epic.OwnerId is not { Length: > 0 } ownerId || !tasks.WorkflowAutoConfirmEnabled(ownerId)) return;

        // Claim сериализован в TaskManager: второй доставщик этого же отчёта получает false.
        if (!tasks.TryClaimWorkflowReport(featureId)) return;

        // Только сохранённый чат-источник: существующий и принадлежащий владельцу фичи (машинный
        // путь — GetOwned, как у прочих доставок; приватный чат — легальный получатель).
        var chat = epic.SourceSessionId is { Length: > 0 } sourceId
            ? sessions.GetOwned(sourceId, ownerId)
            : null;
        if (chat is null)
        {
            TrySettle(featureId, FeatureWorkflowReportStates.Skipped,
                epic.SourceSessionId is { Length: > 0 }
                    ? "чат-источник удалён или не принадлежит владельцу фичи"
                    : "нет чата-источника");
            return;
        }
        // Тот же проект либо оба вне проектов; чат другого проекта — терминально вне доставки.
        if (!string.Equals(chat.ProjectId ?? "", epic.ProjectId ?? "", StringComparison.Ordinal))
        {
            TrySettle(featureId, FeatureWorkflowReportStates.Skipped, "чат-источник другого проекта");
            return;
        }

        // Время карточки — то же число, что ConfirmedAt маршрута (Unix-мс UTC): подпись живой
        // ленты и подпись после перезагрузки по истории не должны разъезжаться.
        var timestamp = new DateTimeOffset(DateTime.SpecifyKind(report.ConfirmedAt, DateTimeKind.Utc))
            .ToUnixTimeMilliseconds();
        var stored = new StoredFeatureWorkflowConfirmedMessage
        {
            FeatureId = featureId,
            ProjectId = epic.ProjectId,
            FeatureTitle = epic.Title,
            TemplateId = report.TemplateId,
            TemplateName = report.TemplateName,
            Skipped = report.Skipped.ToList(),
            ConfirmationSource = report.ConfirmationSource,
            Timestamp = timestamp,
        };
        var live = new FeatureWorkflowConfirmedMessage(stored.FeatureId, stored.ProjectId, stored.FeatureTitle,
            stored.TemplateId, stored.TemplateName, stored.Skipped, stored.ConfirmationSource, stored.Timestamp);

        AppendStoredOnceResult result;
        try
        {
            result = await sessions.AppendStoredOnceAsync(chat.Id, stored, live,
                m => m is StoredFeatureWorkflowConfirmedMessage c && c.FeatureId == featureId);
        }
        catch (Exception ex)
        {
            // Временный сбой записи: отчёт возвращается в очередь с причиной — поднимет его
            // следующий сигнал или следующий старт. Карточка при этом НЕ считается доставленной.
            log.LogWarning(ex, "Отчёт маршрута {Feature}: запись карточки в чат {Chat} не удалась",
                featureId, chat.Id);
            TrySettle(featureId, FeatureWorkflowReportStates.Pending, "запись карточки не удалась: " + ex.Message);
            return;
        }

        switch (result)
        {
            // Added — карточка записана и уже в эфире; Duplicate — она уже в ленте (крах после
            // записи, но до sent): вторая карточки не будет, отчёт закрывается тем же фактом записи.
            case AppendStoredOnceResult.Added or AppendStoredOnceResult.Duplicate:
                TrySettle(featureId, FeatureWorkflowReportStates.Sent);
                break;
            // Чат исчез между проверкой и записью: доставлять некуда — терминально.
            case AppendStoredOnceResult.NotFound:
                TrySettle(featureId, FeatureWorkflowReportStates.Skipped, "чат-источник удалён до записи");
                break;
        }
    }

    // Settle не должен ронять доставку: отказывается он только о уже закрытом отчёте (его
    // взял другой победитель) — это не ошибка этого прохода, а штатный исход гонки.
    private void TrySettle(string featureId, string state, string? reason = null)
    {
        try { tasks.SettleWorkflowReport(featureId, state, reason); }
        catch (Exception ex) { log.LogWarning(ex, "Отчёт маршрута {Feature}: состояние {State} не записано", featureId, state); }
    }
}
