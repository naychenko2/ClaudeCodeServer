using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Http;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Регистрация локальной генерации внутри подсистемы images. Сервисы регистрируются всегда
// (они дешёвые), а тумблер LocalMedia:Enabled читается живьём на каждый вызов: включение на
// машине с GPU не требует рестарта. Шов ILocalMediaProjectAccess регистрирует Main.
public static class LocalMediaRegistration
{
    public static IServiceCollection AddLocalMedia(this IServiceCollection services, IConfiguration config)
    {
        services.AddQuietHttpClient(ComfyClient.HttpClientName, new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Images.LocalMedia",
                Subject: "ComfyUI локальной генерации",
                Consequence: "Локальная генерация картинок и видео недоступна — облачные генераторы работают."))
            // ComfyUI — наш сервис на loopback: системный прокси его не обслуживает
            .WithoutEgressProxy()
            .ConfigureHttpClient(c => c.Timeout = TimeSpan.FromSeconds(60));

        services.AddSingleton<ComfyClient>();

        // Клиент медиа-шлюза (ADR-044): в отличие от ComfyClient ходит ЧЕРЕЗ egress-прокси —
        // шлюз внешний боевой инстанс, а не соседний сервис на loopback. Только https и
        // короткие таймауты на вызов enforcing'ит сам клиент (MediaGatewayClient)
        services.AddQuietHttpClient(MediaGatewayClient.HttpClientName, new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Images.MediaGateway",
                Subject: "Медиа-шлюз",
                Consequence: "Генерация картинок через шлюз на площадке недоступна — локальный ComfyUI работает."))
            .ConfigureHttpClient(c => c.Timeout = TimeSpan.FromSeconds(120));

        // Режим поставщика площадки (data/local-media-provider.json) и ключ инсталляции
        // (data/local-media-provider-secret.json): чтение живьём, смена режима без рестарта
        services.AddSingleton<LocalMediaProviderSettingsStore>();
        services.AddSingleton<MediaGatewayClient>();
        // Удалённый адаптер шва ILocalImageMedia: регистрируется КОНКРЕТНЫМ типом —
        // выбор «локальный или через шлюз» по режиму поставщика делает композиция
        services.AddSingleton<RemoteImageMediaAdapter>();

        services.AddSingleton<LocalMediaJobStore>();
        // Журнал истории медиа-генераций (шаг 2): единственный писатель data/local-media-history/
        services.AddSingleton<ComfyRunHistory>();
        // Реестр prompt_id ComfyUI → происхождение/ETA/исход (шаг 7): «чей этот прогон».
        // Вызывает журнал: Register → enqueued, MarkStarted → started, Complete → finished
        services.AddSingleton(sp => new ComfyPromptLedger(
            time: sp.GetService<TimeProvider>(),
            history: sp.GetService<ComfyRunHistory>()));
        // Настоящие шаги семплера по WebSocket ComfyUI; без связи — оценка по ETA.
        // isOurs = активные задачи local_*/LoRA (стор) + прогоны из реестра (редакторы)
        services.AddSingleton(sp => new ComfyProgressTracker(
            sp.GetRequiredService<LocalMediaJobStore>(), sp.GetRequiredService<ComfyPromptLedger>()));
        services.AddSingleton<LocalMediaService>();
        // Локальный адаптер шва — КОНКРЕТНЫМ типом: его берут звук и видео (в режиме не comfy
        // видят Available=false), а роутер выбирает его же в режиме comfy (К5)
        services.AddSingleton<LocalImageMediaAdapter>();
        // Шов для поставщика «Локальные модели» редактора картинок (модуль ImageEditor):
        // маршрутизатор по режиму поставщика — comfy → ComfyUI, gateway → шлюз, off → недоступно
        services.AddSingleton<ClaudeHomeServer.Services.ImageEditor.ILocalImageMedia, LocalImageMediaRouter>();
        // Шов локальных аудио-моделей для модуля «Звук» (ADR-021): маршрутизатор по режиму
        // поставщика (М6, по образцу видео М4) — comfy → ComfyUI, gateway → медиа-шлюз v2,
        // off → недоступно. Локальный адаптер регистрируется КОНКРЕТНЫМ типом: его берут
        // роутер и DI-проверка монитора (LocalMediaDiTests)
        services.AddSingleton<LocalAudioMediaAdapter>();
        services.AddSingleton<RemoteAudioMediaAdapter>();
        services.AddSingleton<LocalAudioMediaRouter>();
        services.AddSingleton<ClaudeHomeServer.Services.Media.ILocalAudioMedia>(sp => sp.GetRequiredService<LocalAudioMediaRouter>());
        // Шов локальной съёмки видео для модуля «Видео» (ADR-022): маршрутизатор по режиму
        // поставщика (М4, по образцу картинок) — comfy → ComfyUI, gateway → медиа-шлюз v2,
        // off → недоступно. Локальный адаптер регистрируется КОНКРЕТНЫМ типом: его берут
        // роутер и LocalMediaCollector (Sweep)
        services.AddSingleton<LocalVideoMediaAdapter>();
        services.AddSingleton<RemoteVideoMediaAdapter>();
        services.AddSingleton<LocalVideoMediaRouter>();
        services.AddSingleton<ClaudeHomeServer.Services.Media.ILocalVideoMedia>(sp => sp.GetRequiredService<LocalVideoMediaRouter>());
        // Шов обучения LoRA персонажа (ADR-026): потребитель берёт его необязательным параметром, без Images он null
        services.AddSingleton<ClaudeHomeServer.Services.ImageEditor.ILocalLoraTrainer, LocalLoraTrainerAdapter>();
        // Монтаж без ИИ (IAudioDsp/IVideoDsp) здесь НЕ регистрируется: это не генерация картинок,
        // и выключенная images не должна отнимать у редакторов звука и видео ffmpeg — см.
        // MediaDspRegistration (зовёт Program.cs).
        services.AddSingleton<LocalMediaCleanup>();
        // Источник результата для истории (ADR-030 §3): файлы локальной генерации в проекте.
        // Шов необязательный: подсистема images выключена — реализации нет → 410 source_disabled
        services.AddSingleton<IMediaHistoryResultSource, LocalMediaHistorySource>();
        // Источник для прогонов обучения LoRA (ADR-030 §3, ADR-026 §14): обучающие фото в
        // data/lora-training/. Тот же шов и та же вертикаль: images выключена — source_disabled
        services.AddSingleton<IMediaHistoryResultSource, LoraHistorySource>();
        services.AddGatedHostedService<LocalMediaCollector>(config, "images");
        services.AddGatedHostedService<ComfyProgressListener>(config, "images");
        // Монитор очереди ComfyUI (шаг 24): снимок running/queue/lastHour/slots/status для IComfyStats (шаг 26).
        // Shared singleton + hosted: адаптеры и ComfyStats резолвят монитор ПО ТИПУ (GetService<ComfyQueueMonitor>),
        // а не только как IHostedService — иначе GetService<ComfyQueueMonitor>() = null и ComfyStats (обязательный
        // конструктор ComfyQueueMonitor) в DI не строится (ревью шага 26б, critical).
        services.AddSingleton<ComfyQueueMonitor>();
        services.AddGatedHostedFrom<ComfyQueueMonitor>(config, sp => sp.GetRequiredService<ComfyQueueMonitor>(), "images");
        // Снимок медиа-стенда (шаг 26): IComfyStats — опциональная зависимость для Main (подсистема
        // images отключаема: без неё контроллер Main получает null и отвечает {configured:false})
        services.AddSingleton<IComfyStats, ComfyStats>();
        return services;
    }
}
