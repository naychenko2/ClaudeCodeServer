using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Turn;

namespace ClaudeHomeServer.Services.Tasks.Journal;

// Снятие ожидания человека ответом в чате задачи (FS-E3b, «Фичи: упрощение»).
// Подписчик вертикали Tasks на HumanMessageAccepted (издатель — приём хода TurnIntake,
// FS-E3a): человек ответил в чате — задача, к которой привязана эта сессия, больше не
// «ждёт вас». Задачи нет или ожидания нет — ничего не делать.
//
// Правила:
// - Задача находится по sessionId через TaskManager.GetBySession (LinkedSessionId),
//   без SessionManager. Эпик фичи часто НЕ привязан ни к одной сессии (заведён в чате
//   архитектора/человека), но его ключевой чат — звено FeatureKeyChain (чат-запускающий
//   исполнителей, epic.SourceSessionId, epic.ExecutorLaunchedBySessionId): именно туда
//   идут доклады фичи и там человек отвечает. Если привязанной задачи с ожиданием нет —
//   фолбэк: эпик фичи (Role=feature, скоуп владельца) с AwaitingHumanSince != null,
//   у которого sessionId входит в цепочку FeatureKeyChain. Чат, не входящий ни в одну
//   цепочку, и чужого владельца — не трогаем. Если чат входит в цепочки НЕСКОЛЬКИХ
//   ждущих эпиков (оркестраторский чат — звено нескольких фич), снимается ожидание
//   эпика с самым РАННИМ AwaitingHumanSince, при равенстве — лексикографически
//   меньший Id: порядок обхода стора не гарантирован, без tiebreaker'а выбор цели
//   был бы недетерминирован (ревью d1fe55e5, Major).
// - Ключ владельца — из события: задачу ЧУЖОГО владельца не трогаем даже при совпадении
//   SessionId (per-owner изоляция; TurnContext.OwnerId — единственный достоверный
//   источник вне HTTP-запроса).
// - Момент ответа — время приёма события (отметки времени в самом событии нет). Он идёт
//   в ClearAwaitingHuman(id, answeredAt): ожидание, поставленное позже ответа, не
//   снимается — решение по Since держит стор под _awaitLock, а не этот подписчик.
// - Журнал (waiting_cleared) пишет существующий клир в TaskManager. Событие задачи
//   (task_changed) — здесь, после успешного снятия: ни доска, ни страница фичи не живут
//   по одному журналу — фронт обновляет их только по task_changed (lib/tasks.ts,
//   lib/featurePage.ts). Тот же путь, что FS-E2 (SessionMessagingService) и TasksToolset:
//   TaskChangedMessage("updated") через ToTaskBoard после успешного клира. Ожидание не
//   снято (клир вернул null) или задачи нет — ничего не шли.
// - Сбой не роняет подписчика/хоста: Notification-шина гасит исключения подписчиков сама
//   (PublishAsync не бросает никогда), страховка try/catch держит ещё и наш собственный
//   код (GetBySession, ClearAwaitingHuman, вещание) и логирует его.
//
// Создание: IHostedService (Tasks, не Main — граница подсистем держится), регистрация
// явная в TasksSubsystem.Register (AddGatedHostedService) — по образцу
// FeatureTurnJournalSubscriber. Очереди и фоновой записи нет: снятие — in-memory правка
// стора задач с его же дебаунс-сейвом.
public sealed class AwaitingHumanAnswerSubscriber : IHostedService
{
    private readonly TaskManager _tasks;
    private readonly ISessionBroadcaster? _broadcaster;
    private readonly ILogger<AwaitingHumanAnswerSubscriber>? _log;

    // broadcaster — шов рассылки task_changed (тот же факультативный шов, что у
    // SessionMessagingService в FS-E2): в проде зарегистрирован (CoreSeamsGlue),
    // null — только юнит-тесты без рассылки.
    public AwaitingHumanAnswerSubscriber(TaskManager tasks, ITurnEventBus bus,
        ILogger<AwaitingHumanAnswerSubscriber>? log = null, ISessionBroadcaster? broadcaster = null)
    {
        _tasks = tasks;
        _log = log;
        _broadcaster = broadcaster;
        // Подписка в конструкторе: экземпляр создаётся при старте хоста (IHostedService),
        // и к первому человеческому ходу подписчик уже на шине.
        bus.OnNotification<HumanMessageAccepted>(HandleHumanMessage, "Tasks.AwaitingHumanAnswer");
    }

    // IHostedService: создание при старте хоста (подписка развёрнута в конструкторе),
    // остановки ждать нечего: в фоне ничего не пишется.
    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    // Один человеческий ход → снять ожидание привязанной задачи (если оно не новее ответа).
    private async Task HandleHumanMessage(HumanMessageAccepted e)
    {
        try
        {
            var sessionId = e.Turn.SessionId;
            var ownerId = e.Turn.OwnerId;
            if (string.IsNullOrEmpty(ownerId)) return;

            // Задача, к которой привязана сессия.
            var task = _tasks.GetBySession(sessionId);

            // Per-owner: задача чужого владельца не наша даже при совпадении SessionId
            // (и фолбэк по её чату не запускаем: чат чужой).
            if (task is not null && task.OwnerId != ownerId) return;

            // Привязанной задачи нет или она не ждёт человека — чат может быть ключевым
            // чатом фичи, ожидание которой висит на ЭПИКЕ (LinkedSessionId у эпика null).
            // Если привязанная задача САМА ждёт — ответ снимает ТОЛЬКО её, ожидание
            // эпика вместе с ней не снимается: один ответ снимает одно ожидание,
            // вопрос эпика — отдельный и без ответа на него фича не должна уходить
            // в работу (ревью d1fe55e5, п. 4; закреплено тестом
            // ПривязаннаяЗадачаЖдёт_ОтветСнимаетТолькоЕё_ОжиданиеЭпикаНеСнимает).
            if (task is null || task.AwaitingHumanSince is null)
                task = FindEpicInFeatureKeyChat(sessionId, ownerId);
            if (task is null) return;

            // Момент ответа — время приёма события. Ожидание, поставленное позже этого
            // момента, ответ не снимает (решение — под _awaitLock стора, см. перегрузку).
            var cleared = _tasks.ClearAwaitingHuman(task.Id, DateTime.UtcNow);

            // Снятие удалось — вещаем task_changed: payload — обновлённая задача (пара уже
            // снята), а не состояние до ответа; без события доска и страница фичи остались
            // бы на «ждёт вас» при снятом ожидании. Клир вернул null (ожидания нет / оно
            // новее ответа) — события нет: «updated» без изменения не шлём.
            if (cleared is not null && _broadcaster is not null)
                await _broadcaster.ToTaskBoard(cleared.OwnerId!, cleared.ProjectId,
                    new TaskChangedMessage("updated", cleared));
        }
        catch (Exception ex)
        {
            // Сбой не роняет подписчика/хоста: шина гасит, но держим и свой код
            // (и вещание — внутри того же try/catch).
            _log?.LogWarning(ex, "Ожидание человека: не удалось снять ответом в чате {Session}", e.Turn.SessionId);
        }
    }

    // Фолбэк: эпик фичи, у которого сессия — звено цепочки ключевого чата
    // (FeatureKeyChain.Of: чат-запускающий исполнителей → epic.SourceSessionId →
    // epic.ExecutorLaunchedBySessionId) и который ждёт человека. Скоуп владельца —
    // из события: эпики чужих владельцев не рассматриваем (per-owner, как и у основной
    // ветки); список берём из owner-индекса (GetByOwner), чтобы не читать чужих
    // владельцев на каждое сообщение (ревью d1fe55e5, Minor).
    // Выбор цели (ревью d1fe55e5, Major): оркестраторский чат по цепочке
    // most-frequent входит сразу в несколько фич, поэтому из ВСЕХ подходящих
    // ждущих эпиков берём одного — с самым ранним AwaitingHumanSince (самое
    // давнее ожидание), при равенстве — лексикографически меньший Id. Результат
    // предсказуем и не зависит от порядка обхода стора.
    private TaskItem? FindEpicInFeatureKeyChat(string sessionId, string ownerId)
    {
        var own = _tasks.GetByOwner(ownerId);
        return own
            .Where(t => t.Role == TaskRoles.Feature && t.AwaitingHumanSince is not null)
            .Where(epic =>
            {
                var featureTasks = own.Where(t => t.FeatureId == epic.Id).ToList();
                return FeatureKeyChain.Of(epic, featureTasks).Contains(sessionId);
            })
            // Ordinal-компаратор: порядок id не должен зависеть от культуры.
            .OrderBy(epic => epic.AwaitingHumanSince)
            .ThenBy(epic => epic.Id, StringComparer.Ordinal)
            .FirstOrDefault();
    }
}
