using ClaudeHomeServer.Services.ChatContext;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Higgsfield;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.Http;
using ClaudeHomeServer.Services.ImageEditor.Versioning;
using ClaudeHomeServer.Services.Images.Editing.Raster;
using ClaudeHomeServer.Services.Turn;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace ClaudeHomeServer.Services.ImageEditor;

// Редактор картинок — динамический модуль (ADR-018 §10.1): грузится ModuleLoader'ом по записи
// DynamicModules[image-editor], Main его типов не видит. Выключается двумя способами:
// DynamicModules[image-editor].Enabled=false (dll не грузится) или
// Subsystems:ImageEditor:Enabled=false (Register не вызывается). В обоих случаях ручек нет — 404.
//
// Модуль ссылается только на Core: всё внешнее — швы оттуда, реализации регистрируют другие сборки.
// Images — IImageRaster, IImagePlaceSettings, ILocalImageMedia; Spend — ISpendCollector; Main —
// IHiggsfieldAccess, IProjectManager, IFeatureFlagGate, IProjectFiles, ISessionBroadcaster, IChatFeed,
// ISessionDirectory и шина ITurnEventBus (жизненный цикл чата). Растр необязателен: без Images
// ручки transform и jobs отвечают 503 raster_unavailable, а не 500.
public sealed class ImageEditorSubsystem : IAppSubsystem
{
    public string Key => "imageeditor";

    public string Title => "Редактор картинок";

    public string Description => "Правка картинок проекта моделями и без ИИ, персонажи, версии файлов";

    public void Register(IServiceCollection services, IConfiguration config)
    {
        services.AddQuietHttpClient(HiggsfieldMcpClient.HttpClientName, new QuietHttpClientProfile(
            Category: "ClaudeHomeServer.Images.Editor.Higgsfield",
            Subject: "Higgsfield из редактора картинок",
            Consequence: "Правка картинок через Higgsfield недоступна — остальные поставщики работают."));

        services.AddSingleton<HiggsfieldMcpClient>();
        services.AddSingleton<FalImageEditor>();
        services.AddSingleton<HiggsfieldImageEditor>();
        services.AddSingleton<IImageEditor>(sp => sp.GetRequiredService<FalImageEditor>());
        services.AddSingleton<IImageEditor>(sp => sp.GetRequiredService<HiggsfieldImageEditor>());
        // Локальные модели (ComfyUI): шов ILocalImageMedia регистрирует Images. Нет Images — шва нет,
        // драйвер получает null и скрыт в каталоге, а не роняет резолв
        // Шлюз IMediaGpuYieldGate регистрирует Llm: нет вертикали — null, задания уходят сразу
        services.AddSingleton(sp => new LocalImageEditor(sp.GetService<ILocalImageMedia>(),
            sp.GetService<ClaudeHomeServer.Services.Llm.IMediaGpuYieldGate>(),
            sp.GetService<IConfiguration>(), sp.GetService<ILogger<LocalImageEditor>>()));
        services.AddSingleton<IImageEditor>(sp => sp.GetRequiredService<LocalImageEditor>());

        // Фоновая разметка ракурса и эмоции фото персонажей (ADR-027 §9); нет шва IImageLabeler или флага —
        // очередь живёт вхолостую, поводы ничего не ставят
        services.AddSingleton<CharacterPhotoLabeling>();
        services.AddHostedService(sp => sp.GetRequiredService<CharacterPhotoLabeling>());
        services.AddSingleton<CharacterTrainingPhotos>();
        services.AddSingleton<IProjectTrainingPhotoCleaner>(sp => sp.GetRequiredService<CharacterTrainingPhotos>());
        services.AddSingleton<CharacterLoraRuns>();
        // Доводчик итогов обучения LoRA: шов ILocalLoraTrainer регистрирует Images; нет шва — круг пустой
        services.AddSingleton<LoraTrainingFinisher>();
        services.AddHostedService(sp => sp.GetRequiredService<LoraTrainingFinisher>());
        services.TryAddSingleton<IVersionedImageStore, VersionedImageStore>();
        services.AddSingleton<IImageEditSaver, ImageEditSaver>();
        // Шаги, на которые ссылаются нити картинок, чистка рабочей папки не трогает (ADR-019 §1)
        services.AddSingleton(sp =>
        {
            var workspace = ImageEditWorkspace.FromConfig(sp.GetRequiredService<IConfiguration>());
            var threads = sp.GetRequiredService<Threads.ImageThreadStore>();
            workspace.RetainedSteps = threads.ReferencedSteps;
            return workspace;
        });
        // Источник результата для истории (ADR-030 §3): варианты задачи в рабочей папке data/image-editor
        services.AddSingleton<IMediaHistoryResultSource, ImageEditorHistorySource>();
        // Траты пишутся в общий учёт ISpendCollector (вертикаль Spend); выключенный Spend —
        // null, исполнитель тогда только предупреждает в лог
        // ISessionDirectory — это SessionManager, а он собирает контрибьюторов секций промпта,
        // среди которых ImageEditorStateContributor → IImageEditJobs: прямая зависимость замыкает круг
        // и хост на старте зависает. Каталог чатов исполнителю нужен только в момент рассылки события
        services.AddSingleton(sp => ActivatorUtilities.CreateInstance<ImageEditJobService>(
            sp, new LazySessionDirectory(sp)));
        services.AddSingleton<IImageEditJobs>(sp => sp.GetRequiredService<ImageEditJobService>());
        // Правки без ИИ и шаги истории (ADR-018 §9). Без растра шагов нет: фабрика отдаёт null,
        // и контроллер получает его вместо исключения резолва
        services.AddSingleton(sp => sp.GetService<IImageRaster>() is { } raster
            ? new ImageEditSteps(raster, sp.GetRequiredService<ImageEditWorkspace>(), sp.GetRequiredService<IImageEditJobs>())
            : null!);
        // Общая сборка входа запуска и блок нитей хвостом хода: им же пользуется MCP-тулсет
        services.AddSingleton<ChatContext.ImageContextLaunch>();
        // Разбор сюжета для подбора фото персонажа: без дешёвого раннера его нет, подбор тогда не работает
        services.AddSingleton(sp => sp.GetService<ClaudeHomeServer.Services.Llm.ICheapTextRunner>() is { } runner
            ? new CharacterSceneParser(runner)
            : null!);
        // Категория неоднозначного запроса для «Авто» локальных моделей: без дешёвого раннера — только правила
        services.AddSingleton(sp => sp.GetService<ClaudeHomeServer.Services.Llm.ICheapTextRunner>() is { } runner
            ? new ImageRouteClassifier(runner)
            : null!);
        services.AddSingleton<ImageEditLaunchAssembler>();
        // Гейт области ручек: проект или личный чат вне проекта (разрез image-editor-personal-chats)
        services.AddSingleton<Controllers.ImageEditScopeGate>();
        // Кэш детекции лиц (ADR-028, этап 2): повторный запрос на те же байты не дублирует
        // прогон ComfyUI; в кэш — только успешные результаты
        services.AddSingleton<Faces.FaceDetectionCache>();
        services.AddPromptSectionContributor<Chats.ImageEditorStateContributor>();
        // Нити картинок и фокус чата (ADR-019 §1): хранилище в data/image-threads, живёт и умирает
        // вместе с чатом по событиям шины session/deleted и session/branched
        services.AddSingleton(sp => Threads.ImageThreadStore.FromConfig(sp.GetRequiredService<IConfiguration>()));
        services.AddHostedService<Threads.ImageThreadLifecycle>();
        // Вид «image» контекста чата (ADR-023): Validate/Describe и засев из фокуса картинки
        services.AddContextKindProvider<ChatContext.ImageContextKind>();
        // Сохранённые человеком файлы чата для «Зафиксировать только этот чат» (ADR-023 §3.3)
        services.AddSingleton<ClaudeHomeServer.Services.ChatContext.IChatSavedFiles, ChatContext.ImageSavedFiles>();
        // Следы нити в ленте и событие image_thread_changed; нить идёт за переименованным файлом.
        // Варианты готовой задачи становятся версиями нити по событию исполнителя
        services.AddSingleton(sp =>
        {
            var threads = ActivatorUtilities.CreateInstance<Threads.ImageThreadService>(sp);
            threads.Watch(sp.GetRequiredService<ImageEditJobService>());
            return threads;
        });
        // Шов «Видео → Картинки» (ADR-022 §3): кадр версии нити и черновик «Новая картинка» для кадра сцены
        services.AddSingleton<ClaudeHomeServer.Services.Media.IImageFrameSource>(sp =>
            ActivatorUtilities.CreateInstance<Threads.ImageFrameSource>(sp));
        // Выбор человека в полосе «Картинки» проекта: data/image-editor-prefs, его наследуют новые
        // нити и запуск агентом без аргументов
        services.AddSingleton(sp => Prefs.ImageProjectPrefsStore.FromConfig(sp.GetRequiredService<IConfiguration>()));
        services.AddSingleton<Prefs.ImageProjectPrefsService>();
        // Нить с задачей, оборванной перезапуском, не висит в «Рисуем…»: сверка при старте
        services.AddHostedService<Threads.ImageThreadRecovery>();
        services.AddHostedService<Threads.ImageThreadPathTracker>();
        // MCP-сервер редактора для агента любого чата проекта (ADR-019 §4): маршрут общий,
        // POST /mcp/image-editor/{sessionId}, реестр Main находит тулсет среди IMcpToolset
        services.AddSingleton<ClaudeHomeServer.Services.Mcp.Http.IMcpToolset, Mcp.ImageEditorToolset>();
        // Агент позвал local_* напрямую: картинка результата получает ту же карточку, что запуск через image_*
        services.AddSingleton<ClaudeHomeServer.Services.Media.ILocalMediaAdopter, Threads.LocalImageAdopter>();
    }

    // Отложенный резолв каталога чатов: см. регистрацию ImageEditJobService
    private sealed class LazySessionDirectory(IServiceProvider sp) : ClaudeHomeServer.Services.ISessionDirectory
    {
        private ClaudeHomeServer.Services.ISessionDirectory Inner =>
            sp.GetRequiredService<ClaudeHomeServer.Services.ISessionDirectory>();

        public ClaudeHomeServer.Models.Session? GetById(string id) => Inner.GetById(id);

        public IReadOnlyCollection<ClaudeHomeServer.Models.Session> GetAll() => Inner.GetAll();

        public string? ResolveOwnerId(ClaudeHomeServer.Models.Session s) => Inner.ResolveOwnerId(s);

        public Task<IReadOnlyList<ClaudeHomeServer.Protocol.StoredMessage>> GetHistoryAsync(string sessionId) =>
            Inner.GetHistoryAsync(sessionId);

        public bool SetWikiMark(string sessionId, string? mark) => Inner.SetWikiMark(sessionId, mark);

        // В2-W1 (Major 1, вердикт R-В2-W1): обёртка делегирует боевому каталогу —
        // DIM-заглушки в интерфейсе больше нет, ленивый резолв обязан пробросить вопрос.
        public bool HasPendingMessage(string sessionId) => Inner.HasPendingMessage(sessionId);
    }
}
