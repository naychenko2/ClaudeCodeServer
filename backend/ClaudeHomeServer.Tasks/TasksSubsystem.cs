using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Plugins;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Tasks.Projector;

namespace ClaudeHomeServer.Services.Tasks;

// Подсистема задач (вертикаль Tasks, Этап 5): домен задач + доска агентов (BoardService)
// и планировщик напоминаний/автозапуска (TaskSchedulerService).
//
// `DailyBriefingService` остался в корне Services как кросс-вертикальный фасад
// (Tasks+Notes+Llm) — класть его в Notes нельзя (потянет Task), в Task нельзя
// (потянет Notes+Llm). Регистрируется отдельной строкой в Program.cs рядом с
// `PersonaAutomationService`. Шов `Tasks → IDailyBriefingRunner` (Core) —
// единственная обратная связь: TaskSchedulerService дёргает брифинг раз в сутки в
// таймзоне владельца.
//
// `TaskExecutionService` сознательно НЕ здесь (этап 4 — расщепление SessionManager):
// внутри него четыре ребра «вертикаль → вертикаль», которые allow-list не лечит.
//
// Известные границы (сознательные):
// 1) `ClaudeHomeServer.Services.Llm` — `ICheapTextRunner` для `TaskAiService`
//    (генерация описания/подзадач/классификация/нормализация/дедуп) — префикс-шов,
//    как у `Git`/`Backgrounds`/`Deploy`/`Changelog`/`ProjectIcons`.
// 2) `ClaudeHomeServer.Hubs` — `IHubContext<SessionHub>` для `TaskSchedulerService`
//    (`BroadcastTaskChangedAsync`/напоминания). Префикс-шов.
// 3) Точечные допуски к корню `ClaudeHomeServer.Services.*` — общая инфраструктура
//    («вертикаль → спинка», по аналогии с `Spend`/`Knowledge`):
//    - `SessionManager` — реализует `ISessionDirectory` (Core) — `BoardService` берёт
//      живые сессии по id;
//    - `PersonaManager` — реализует `IPersonaLookup` (Core) — `TaskManager` берёт
//      персону для лога спавна регулярной задачи;
//    - `NotificationService` — реализует `ITaskNotificationDispatcher` (Core) —
//      `TaskSchedulerService` шлёт напоминания;
//    - `ProjectEventLogService` — реализует `IProjectEventLogService` (Core) —
//      `TaskManager.LogTask` пишет событие в проектный лог (только для задач с
//      `projectId`).
// 4) Точечный допуск к `ClaudeHomeServer.Protocol.NotificationMessage` — параметр
//    public-метода `TaskSchedulerService.SendNotificationAsync`. Префикс
//    `ClaudeHomeServer.Protocol` снят (волна 3).
// 5) Шов `Tasks → Models.Session` (статика) — снят (эксперимент-4). Раньше
//    `TaskManager.ctor` мутировал статические `Session.TaskSourceSessionResolver`/
//    `TaskDoneResolver`, из чего `Session` (Core) вычислял `ParentSessionId`/`TaskDone`.
//    Теперь вычисления живут в спине: `SessionTaskLinks` (Core) поверх шва `ITaskLookup`,
//    а на wire их дописывает конвертер `Session` в Main — связь вертикаль → модель
//    через явный Core-порт, а не скрытую статическую запись из конструктора.
public sealed class TasksSubsystem : IAppSubsystem
{
    public string Key => "tasks";

    public string Title => "Задачи";

    // Ядро (CanDisable=false, S2b-1): ядро проектов (Controllers/ProjectsController.cs:26) и
    // TeamWaveService (Services/Team/TeamWaveService.cs:89) требуют TaskManager обязательным параметром.
    public bool CanDisable => false;

    public void Register(IServiceCollection services, IConfiguration config)
    {
        // Задачи: in-memory + data/tasks.json (порядок критичен — TaskManager создаётся
        // первым, потому что TaskSchedulerService и BoardService зависят от него.
        // Microsoft DI порядок регистраций не учитывает при резолве, но singleton-резолв
        // случается лениво — на первом обращении из контроллера либо hosted-сервиса;
        // к тому моменту DI гарантирует все зависимости.
        // Читатель коммита дерева для гейта предгейта (NC-P1b); без него TaskManager закрывает шаги как раньше
        services.AddSingleton<GitWorktreeHeadReader>();
        services.AddSingleton<ClaudeHomeServer.Services.Composition.IWorktreeHeadReader>(sp => sp.GetRequiredService<GitWorktreeHeadReader>());
        // Коммиты задачи и дифф коммита для экрана этапа (D1a): тот же читатель git, второй интерфейс
        services.AddSingleton<ClaudeHomeServer.Services.Composition.IWorktreeCommitReader>(sp => sp.GetRequiredService<GitWorktreeHeadReader>());
        // Сборка экрана этапа (D1a): только чтение; опциональные швы (git, лента чата) — null при их отсутствии
        services.AddSingleton<StageScreenService>();
        services.AddSingleton<TaskManager>();
        // Шов «чат привязан к фиче?» для SessionManager (S2d-7b-2): живёт рядом с TaskManager
        services.AddSingleton<ClaudeHomeServer.Services.IFeatureChatLinks, FeatureChatLinks>();
        // Шов «текущий этап фичи — интервью?» для контрибьютора директивы оркестратора
        // (S-IV доработка, M1): граница Prompts→Tasks закрыта Core-шовом; при выключенной
        // Tasks заглушку регистрирует CoreRegistration (образец — IFeatureChatLinks выше).
        services.AddSingleton<ClaudeHomeServer.Services.Composition.IFeatureInterviewStage, FeatureInterviewStage>();
        // Шов «бриф интервью для задачи» для TaskExecutionService (S-IV доработка, M2):
        // бриф читается по ссылке на эпик, root-конструктор не держит FeatureStartStore.
        services.AddSingleton<ClaudeHomeServer.Services.Composition.IFeatureBriefReader, FeatureBriefReader>();
        // ADR-043 I9 (шаг A3, дефект 01937d1e, ревью M4): шов пробуждения движка фичи —
        // no-op-заглушка («не моё» на любое пробуждение). С C2C3 боевую реализацию
        // (TeamFeatureEngineWake) регистрирует Program.cs ПОСЛЕ AddSubsystems: MS DI берёт
        // последнюю регистрацию, так что здесь заглушка остаётся для контейнеров из одной
        // вертикали (тесты шва). При выключенной Tasks шов регистрирует CoreRegistration
        // (NoFeatureEngineWake): инвариант I9 — резолвится в любой конфигурации.
        services.AddSingleton<IFeatureEngineWake, NoFeatureEngineWake>();
        // Форвардер, а не вторая регистрация: иначе второй экземпляр `TaskManager`
        // перезаписывает статические резолверы на `Session` и иерархия чатов для новых задач
        // отмирает (см. DuplicateSingletonRegistrationTests).
        services.AddSingleton<ITaskStatusReader>(sp => sp.GetRequiredService<TaskManager>());
        services.AddSingleton<TaskAiService>();
        services.AddSingleton<MyTasksQuery>();
        services.AddSingleton<BoardService>();
        // Агрегат фичи (режим «Исполнение фичи»): чистая проекция TaskItem'ов в FeatureRun.
        // Зависимость только на TaskManager (тот же singleton, что выше) — нового шва нет.
        services.AddSingleton<FeatureProjector>();
        // Напоминание оркестратору об устаревшем голосе фичи — хвост хода ключевого чата (InTurnTail).
        services.AddPromptSectionContributor<FeatureVoiceReminderContributor>();
        // Счётчик локальных исполнителей в хвосте хода оркестратора (InTurnTail) и серверный пинок
        // при их простое. Шовы ILocalExecutorRoster / IKeyChatCardSender (Core) реализует Main.
        services.AddPromptSectionContributor<LocalExecutorsContributor>();
        services.AddGatedHostedService<LocalIdleNudgeService>(config, "tasks");
        // В2-W1 (orchestrator-guard): сторож фичи — напоминание в ключевой чат простаивающей
        // фичи (кулдаун, потолок, счётчик безрезультатных; состояние на диске data/feature-watch/).
        // Швы IKeyChatCardSender / ISessionDirectory (Core) — те же, что у пинка простоя.
        // Singleton + hosted через AddGatedHostedFrom (как у shared-сервисов Llm): фоновый цикл
        // стоит под гейтом Testing/подсистемы, а сам singleton зарегистрирован всегда — иначе
        // DI-шов IFeatureStallActionHandler ниже оставался бы с фабрикой, кидающей «No service
        // for FeatureWatchService» в тестовых хостах (гейт подсистемы отключаемость не обходит).
        services.AddSingleton<FeatureWatchService>();
        services.AddGatedHostedFrom(config, sp => sp.GetRequiredService<FeatureWatchService>(), "tasks");
        // В2-W2: действия кнопок карточки FeatureStalled — тот же singleton-инстанс сторожа
        // (состояние сторожа и замок тика общие).
        services.AddSingleton<IFeatureStallActionHandler>(sp => sp.GetRequiredService<FeatureWatchService>());
        // Доработка B2 (ревью 0c86cb0d, пункт 1): сброс бюджета пробуждений при переключении
        // режима штаба — тот же singleton-инстанс сторожа (состояние и замок тика общие).
        services.AddSingleton<IFeatureWakeBudget>(sp => sp.GetRequiredService<FeatureWatchService>());
        // Журнал событий фичи (волна 3, Б8a): append-only JSONL, источник точной статистики.
        // Зависимость только на IConfiguration (DataPath) — новых швов нет.
        services.AddSingleton<FeatureJournalStore>();
        // Авторезюме фичи по кнопке (W4-ANB, разрез §4): кэш LRU в памяти процесса, single-flight.
        // Шов Tasks → Llm (ICheapTextRunner) уже declared — тот же, что у TaskAiService.
        services.AddSingleton<FeatureSummaryService>();
        // Журнал ходов фичи (волна 3, Б8c): подписчик TurnCompleted пишет строку kind=turn
        // для ходов сессий, привязанных к задаче фичи. IHostedService (Tasks, не Main —
        // граница подсистем держится): явная регистрация, НЕ побочный эффект TaskSchedulerService
        // (тот был хрупкой связью: убрали параметр — журнал ходов молча пуст). Запись диска —
        // в фоне (очередь), не на потоке завершения хода.
        services.AddGatedHostedService<FeatureTurnJournalSubscriber>(config, "tasks");
        // Снятие ожидания человека ответом в чате задачи (FS-E3b): подписчик
        // HumanMessageAccepted находит задачу по LinkedSessionId и снимает ожидание
        // (older-ответ не снимает свежее ожидание — решает TaskManager под своим локом).
        // IHostedService (Tasks, не Main — граница подсистем держится), явная регистрация
        // по образцу строки выше.
        services.AddGatedHostedService<AwaitingHumanAnswerSubscriber>(config, "tasks");
        // Ф1 (orchestrator-guard): след молчания хода-реакции на доклад задачи фичи — подписчик
        // turn/delegator-reaction пишет report_silent в журнал фичи и ставит «ждёт человека»
        // на эпике. IHostedService (Tasks, не Main — граница подсистем держится), явная
        // регистрация по образцу подписчиков выше.
        services.AddGatedHostedService<DelegatorReactionSubscriber>(config, "tasks");
        // Стор шаблонов процесса фичи (data/workflow-templates.json): singleton — лок на файл один.
        services.AddSingleton<WorkflowTemplateStore>();
        // Стор стартов фич (data/feature-starts.json, B1 разреза «Персоны заводят фичи сами»):
        // persisted-операции с per-key идемпотентностью; сага по записи — FeatureStartService (Main).
        services.AddSingleton<FeatureStartStore>();
        // Рекоменд маршрута фичи (B4a, разрез workflow §5): шов Tasks → Llm (ICheapTextRunner)
        // уже declared — тот же, что у TaskAiService; запись только через TaskManager (И7).
        services.AddSingleton<WorkflowRecommender>();
        // Шов IPersonaAutomationRunner (Core) — регистрация фабрики вынесена в
        // Program.cs рядом с `PersonaAutomationRunnerAdapter`, потому что адаптер
        // живёт в Main (обёртка над `PersonaAutomationService`).
        services.AddGatedHostedService<TaskSchedulerService>(config);
        // Обработчик права tasks:read моста панели (ADR-031 §2.4, §3.4, шаг 3.5):
        // операция tasks.list. Регистрирует сама вертикаль-владелец (направление
        // Tasks → Core ← Plugins, прямой ссылки на Plugins нет). Мост (Plugins)
        // резолвит IEnumerable<IPluginCapability> и находит этот обработчик по
        // домену «tasks». Гейт подсистемы — структурный: при Subsystems:Tasks:Enabled=false
        // Register не зовётся, шва в DI нет, и tasks:read → unavailable (503) у моста.
        services.AddSingleton<IPluginCapability, TasksPluginCapability>();
    }
}
