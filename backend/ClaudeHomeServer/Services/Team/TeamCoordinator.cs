using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.Team;

// Координатор режима «Командная реализация» (этап 4, шаг 2г-3а плана выноса штаба,
// docs/research/session-core-split-2026-09.md). Сейчас здесь живут автономные утилиты
// планирования (тексты отказа и широковещания о старте/финише планировщика). Это
// минимальный заводимый блок, чтобы следующие шаги 2г-3б/3в/3г наращивали класс
// дальше, оставляя в SessionManager тонкие обёртки-делегаты.
//
// Owning-паттерн: экземпляр создаётся в конструкторе SessionManager, а не через DI
// (TeamPlanningService приходит из SessionManager). Так разорван цикл «SessionManager
// хочет TeamCoordinator, TeamCoordinator хочет SessionManager» без Lazy<T> и без новых
// швов на этом шаге. Когда придёт шаг 2г-4, регистрация переедет в Program.cs, а
// owning-обёртки в SessionManager будут сняты.
//
// На этом шаге швов нет: TeamCoordinator использует собственную зависимость SignalR
// (как TeamWaveService), а статические утилиты не ссылаются на состояние ядра.
internal sealed class TeamCoordinator
{
    private readonly ISessionBroadcaster _broadcaster;

    internal TeamCoordinator(ISessionBroadcaster broadcaster)
    {
        _broadcaster = broadcaster;
    }

    // === Обработчики волны: собственность вертикали, а не ядра (шаг 2г-4, волна 1) ===
    // Ставит их TeamWaveService (синглтон DI), читают TeamDecisionService, TeamPlanService,
    // TeamWakeupService, TeamTurnCompletionService и четыре ветки самого SessionManager.
    // Раньше все четыре жили публичными Func-свойствами НА ЯДРЕ, и вертикаль ходила за своим
    // обработчиком: TeamWaveService клал — TeamDecisionService забирал. Круговой маршрут
    // через чужой объект, а не разрыв цикла, как утверждали комментарии (они писались до
    // переезда тела штаба и устарели; разбор — docs/research/team-di-migration-2026-09.md §3).
    //
    // Почему держатель именно здесь, а не в DI: TeamWaveService приходит из DI, а четыре
    // читающих сервиса создаёт SessionManager в своём конструкторе — общего адреса, кроме
    // ядра, у них пока нет. Координатор доступен обеим сторонам (ядро отдаёт его через
    // TeamHandlers), поэтому экземпляр гарантированно один и в бою, и в тестах. Полный
    // переезд на DI — следующая волна; тогда TeamHandlers уйдёт вместе с owning-паттерном.
    //
    // Nullable по-прежнему: TeamWaveService может не создаваться вовсе (тесты ядра без
    // штаба), и тогда ветки волны просто не срабатывают — как и раньше.

    // Раздача волны исполнителям по подтверждённому плану. Возвращает ФАКТИЧЕСКИ созданные
    // задачи волны (R-SA1 M1): пустой список — волна молча ничего не раздала (нечего
    // раздавать, предыдущая волна не закрыта, гард придержал), и вызывающий не имеет права
    // называть это «started».
    // S-AP (уточнение по блокеру): автор решения по plan-артефакту штабной волны выводит
    // сам TeamWaveService по поводу вызова (UserCommand → человек, StateCatchUp → "auto") —
    // добавочный план старого маршрута авто-утверждён и зовётся поводом StateCatchUp.
    internal Func<Session, TeamImplementPlan, TeamWaveTrigger, Task<IReadOnlyList<TaskItem>>>? WaveStarter { get; set; }

    // Карточка эскалации + уведомление с push: единая точка на все триггеры (Э4).
    internal Func<Session, TeamEscalation, Task>? EscalationRaiser { get; set; }

    // ASK-вопрос интервью будит человека уведомлением и push (Э8).
    internal Func<Session, Task>? QuestionNotifier { get; set; }

    // Кнопки skip/drop карточки эскалации закрывают под-задачу тем же путём, что доклад
    // исполнителя — иначе волна не закрывалась до ручного tasks_complete (Minor, волна 3).
    internal Func<string, string, Task>? SubtaskDropHandler { get; set; }

    // Снятие устаревших гейт-карточек волны человеческим решением по плану (C1b3 доработка,
    // блокер снят Александром): «Изменить остаток плана» — решение О
    // ПЛАНЕ, и висящая карточка «Волна N закрыта. Запустить следующую?» после него устарела.
    // Реализация — TeamWaveService: гашение идёт под локом волны, тем же, что публикация
    // карточки закрытием волны, иначе карточка-сирота. Читают TeamDecisionService.
    internal Func<string, string, Task>? WaveGateCloser { get; set; }

    // Карточка FeatureStalled сторожа фичи (В2-W2, orchestrator-guard): действие кнопки
    // исполняет вертикаль Tasks (реализация IFeatureStallActionHandler — FeatureWatchService).
    // Вешает FeatureEscalationChannel при прогреве (StartupWarmup), читает TeamDecisionService.
    internal IFeatureStallActionHandler? FeatureStallHandler { get; set; }

    // Сброс бюджета пробуждений фичи (доработка B2, ревью 0c86cb0d, пункт 1): вертикаль
    // Tasks (реализация IFeatureWakeBudget — FeatureWatchService) сбрасывает накопительный
    // счётчик и серию без продвижения при переключении режима штаба. Вешает
    // FeatureEscalationChannel при прогреве (тот же узел, что FeatureStallHandler),
    // читает TeamEnableService.
    internal IFeatureWakeBudget? WakeBudget { get; set; }

    // Текст причины отказа для карточки (по Failure): разные советы под разные корни —
    // обрыв по токенам не то же, что «уточните задачу», и таймаут не вина человека.
    public static string PlannerFailureReason(TeamPlanningService.Failure f) => f switch
    {
        TeamPlanningService.Failure.TimedOut => TeamPlanningService.PlannerTimeoutReason,
        TeamPlanningService.Failure.Truncated => TeamPlanningService.PlannerTruncatedReason,
        TeamPlanningService.Failure.InvalidJson => TeamPlanningService.PlannerInvalidJsonReason,
        _ => "Планировщик не смог построить план — уточните задачу",
    };

    // Заголовок и тело карточки отказа планировщика: для СВЕЖЕЙ вводной (не правки).
    // reason — строковый ключ причины (PlannerTimeoutReason / PlannerTruncatedReason /
    // PlannerInvalidJsonReason / fallback «Планировщик не смог…»). У каждой причины —
    // своё название и свой совет: таймаут «не ваша вина, повторите», обрыв «план не
    // уместился в лимит, попробуйте короче», невалидный JSON «повторите».
    public static (string Title, string Details) FreshFailureText(string request, string? reason) =>
        reason switch
        {
            TeamPlanningService.PlannerTimeoutReason => (
                "План не построился: планировщик не уложился во время",
                TeamImplementPrompts.PlanTimeoutDetails(request)),
            TeamPlanningService.PlannerTruncatedReason => (
                "План не построился: планировщик не уместил план в лимит вывода",
                TeamImplementPrompts.PlanTruncatedDetails(request)),
            TeamPlanningService.PlannerInvalidJsonReason => (
                "План не построился: планировщик вернул неразборчивый план",
                TeamImplementPrompts.PlanInvalidJsonDetails(request)),
            _ => (
                "План по вашей вводной не построился",
                TeamImplementPrompts.PlanFailedDetails(request, reason)),
        };

    // Заголовок и тело карточки отказа для ПРАВКИ: «Изменить план» отдельно от
    // первоначальной вводной, потому что старая карточка уже погашена.
    public static (string Title, string Details) EditFailureText(string feedback, string? reason) =>
        reason switch
        {
            TeamPlanningService.PlannerTimeoutReason => (
                "План не пересобрался: планировщик не уложился во время",
                TeamImplementPrompts.PlanEditTimeoutDetails(feedback)),
            TeamPlanningService.PlannerTruncatedReason => (
                "План не пересобрался: планировщик не уместил правку в лимит вывода",
                TeamImplementPrompts.PlanEditTruncatedDetails(feedback)),
            _ => (
                "Правка не привела к новой версии плана",
                TeamImplementPrompts.PlanEditFailedDetails(feedback, reason)),
        };

    // Событие «планировщик запущен» для ленты. Контракт (для Киры):
    //  • start=true  — планировщик запущен, фронт рисует «Штаб планирует…» и блокирует
    //                   кнопки повтора. Остальные поля диагностические (для логов).
    //  • start=false — планировщик закончил: Success=true → SubtaskCount/WaveCount/Route;
    //                   Success=false → Failure (тот же текст, что в карточке отказа).
    // Событие ТРАНЗИТНОЕ: в историю не пишется (карточка плана или карточка отказа уже там,
    // дублировать не надо), и при рестарте сервера не восстанавливается — спиннер просто
    // не показывается, карточка подтянется через /api/.../history.
    public Task BroadcastTeamPlanningStartedAsync(string sessionId, TeamPlanningService.Result r, string? plannerPersonaId) =>
        _broadcaster.ToSession(sessionId, new TeamPlanningMessage(
            Start: true,
            Success: false,
            SubtaskCount: 0,
            WaveCount: 0,
            ElapsedMs: 0,
            Route: r.Route?.Model,
            Failure: null,
            PersonaId: plannerPersonaId,
            PromptChars: r.PromptChars,
            ResponseChars: 0) with { SessionId = sessionId });

    public Task BroadcastTeamPlanningFinishedAsync(string sessionId, TeamPlanningService.Result r, string? plannerPersonaId) =>
        _broadcaster.ToSession(sessionId, new TeamPlanningMessage(
            Start: false,
            Success: r.Plan is not null,
            SubtaskCount: r.Plan?.Subtasks.Count ?? 0,
            WaveCount: r.Plan?.WaveCount ?? 0,
            ElapsedMs: (long)r.Elapsed.TotalMilliseconds,
            Route: r.Route?.Model,
            Failure: r.Plan is null ? PlannerFailureReason(r.Failure) : null,
            PersonaId: plannerPersonaId,
            PromptChars: r.PromptChars,
            ResponseChars: r.ResponseChars) with { SessionId = sessionId });
}
