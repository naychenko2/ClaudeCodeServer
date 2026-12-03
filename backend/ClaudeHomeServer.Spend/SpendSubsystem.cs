using ClaudeHomeServer.Services.Composition;

namespace ClaudeHomeServer.Services.Spend;

// Подсистема Spend: аналитика расхода токенов (Spend Analytics v2) —
// `SpendStore` (хранилище записей + дневные агрегаты, реализует `ISpendCollector`),
// `SpendAnalyticsService` (дашбордные запросы: разрезы по чатам/проектам/задачам/
// персонам/пользователям/провайдерам), `TaskPromptMetricsStore` (замеры размера
// постановки задач по секциям — разрез «Задача» в аналитике) и фоновый
// `SpendMaintenanceService` (backfill истории + rollup за окном).
//
// Границы (сознательные):
// - Источник истины — свой стор `data/spend/*`. Бэкап идёт общим правилом `data/`,
//   отдельно ничего не прописываем.
// - `ISpendCollector` форвардится НА `SpendStore` через явный `sp => sp.GetRequiredService<SpendStore>()`,
//   чтобы интерфейс и конкретный тип указывали на ОДИН инстанс. `AddSingleton<ISpendCollector, SpendStore>()`
//   завёл бы второй экземпляр стора и разъехался с коллектором — данные расползлись бы.
// - `SessionManager`/`ProjectManager`/`TaskManager`/`PersonaManager`/`UserStore`/`ChatHistoryService`
//   из корня Services — «вертикаль → спинка» (общая инфраструктура доменных моделей),
//   как у `Git`/`Tts`/`Images`/`Deploy`.
// - `LlmProviderRegistry` (`Services/Llm`) — шов к слою LLM-провайдеров: цены и
//   возможности нужны для расчёта стоимости токенов, как у `Git`/`Backgrounds`/`Deploy`.
public sealed class SpendSubsystem : IAppSubsystem
{
    public string Key => "spend";

    public string Title => "Аналитика расхода";

    public void Register(IServiceCollection services, IConfiguration config)
    {
        services.AddSingleton<SpendStore>();

        // `ISpendCollector` должен указывать на ТОТ ЖЕ экземпляр `SpendStore`,
        // иначе коллектор и стор разъедутся по данным.
        services.AddSingleton<ISpendCollector>(sp => sp.GetRequiredService<SpendStore>());
        services.AddSingleton<ISpendDetailReader>(sp => sp.GetRequiredService<SpendStore>());

        services.AddSingleton<SpendAnalyticsService>();

        // Скорость ответа облачных ходов (сессионная): агрегат по провайдерам и моделям
        // из детальных записей расхода. Тот же SpendStore, что у аналитики.
        services.AddSingleton<SpendAnswerSpeedService>();

        // Шов расхода по фиче (обзор фич, волна 3, шаг Б9a): читает тот же SpendStore.
        // Регистрация здесь, а не в Main: при выключенной подсистеме (гейт
        // Subsystems:spend:Enabled) Register не вызывается, шов не зарегистрирован,
        // и потребитель (TasksController, шаг Б9b) берёт его опциональным.
        services.AddSingleton<ISpendFeatureReader, SpendFeatureReader>();

        // Шва агрегации расхода по провайдерам (планы и прогнозы, шаг Б2): читает тот же
        // SpendStore. Шов опционален у потребителя: при выключенной подсистеме (гейт
        // Subsystems:spend:Enabled) Register не вызывается, шва нет — в Llm он приходит
        // `ISpendProviderReader?` (прецедент ISpendCollector в Llm), это «аналитика
        // выключена», не 500.
        services.AddSingleton<ISpendProviderReader, ProviderSpendReader>();

        // Шва чтения расхода владельца (детский режим, шаг KM-B5a): читает тот же SpendStore.
        // Регистрация здесь, а не в Main: при выключенной подсистеме (гейт
        // Subsystems:spend:Enabled) Register не вызывается, швы нет (`null` у потребителя
        // KM-B5c — он решает «бюджет не проверить», fail-closed), это законно.
        services.AddSingleton<IOwnerSpendReader, OwnerSpendReader>();

        // Замеры размера постановки задач по секциям (разрез «Задача» в аналитике).
        services.AddSingleton<TaskPromptMetricsStore>();

        // Фоновое обслуживание: backfill истории + rollup за окном.
        services.AddGatedHostedService<SpendMaintenanceService>(config);
    }
}