using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images;

// Локальная генерация аватаров через ComfyUI (шов ILocalImageMedia, ADR-018 «Локальные
// модели»): драйвер IImageGenerator с ключом "local". Работает и на нашем инстансе
// (ComfyUI на своей GPU), и на площадке — шов регистрирует подсистема images
// (LocalMedia/LocalMediaRegistration.cs:37), тумблер LocalMedia:Enabled читается живьём.
//
// В режим «Автоматически» НЕ входит (AutoEligible = false): auto — для облачных провайдеров,
// local выбирается только явно для места. Инвариант держится в единственной точке —
// auto-ветка Resolve у ImageGenerationService.
//
// Генерация асинхронная с опросом: SubmitAsync ставит задачу в очередь ComfyUI и отдаёт
// ticket (prompt_id), дальше PollAsync опрашивается до Completed. Failed, потолок ожидания
// и занятая очередь (Busy) → пустой результат без исключения наружу: вызывающий показывает
// инициалы, а догоняет картинку ImageBackfillService (у него причина «no-image» транзиентная).
public sealed class LocalImageGenerator : IImageGenerator
{
    // Потолок ожидания генерации: очередь локальной видеокарты может быть занята долго,
    // но человек, ждущий аватар, не должен ждать вечно — по таймауту отдаём инициалы,
    // прогон дотерпится или будет повторён догоняющей генерацией.
    private static readonly TimeSpan DefaultTotalTimeout = TimeSpan.FromMinutes(3);

    // Интервал опроса статуса — как у редактора картинок (LocalImageEditor.PollInterval)
    private static readonly TimeSpan DefaultPollInterval = TimeSpan.FromSeconds(2);

    // Переопределяются тестами: потолок в 3 минуты не должен растягивать прогон тестов
    internal TimeSpan TotalTimeout { get; set; } = DefaultTotalTimeout;
    internal TimeSpan PollInterval { get; set; } = DefaultPollInterval;

    private readonly ILocalImageMedia _media;
    private readonly ILogger<LocalImageGenerator> _logger;

    public string Key => "local";
    public string DisplayName => "Локальные модели (ComfyUI)";

    // Заведён ли поставщик: тумблер LocalMedia:Enabled (даже если ComfyUI сейчас лежит —
    // это разберёт SubmitAsync/PollAsync пустым результатом, а не исключением)
    public bool Enabled => _media.Configured;

    // В «Автоматически» не входит ни при каком Enabled: только явный выбор места
    public bool AutoEligible => false;

    // Курируемый список — модели, которые знает шов (LocalImageModels.IsKnown,
    // Core/Services/ImageEditor/ILocalImageMedia.cs:96): пикер не даст выбрать то,
    // что SubmitAsync отвергнет как «неизвестная модель»
    public IReadOnlyList<ImageModelInfo> Models { get; } =
    [
        new(LocalImageModels.Quality, "Qwen-Image 2.1", "По умолчанию · качество"),
        new(LocalImageModels.Turbo, "Qwen-Image 2.1 Turbo", "Быстрее · 8 шагов"),
        new(LocalImageModels.Klein, "FLUX.3 Klein", "Персонаж по фото · апсемплер промпта"),
        new(LocalImageModels.H3Image, "MiniMax H3-Image", "До 16 картинок на входе"),
        new(LocalImageModels.Fibo2, "Fibo 2.0", "Качественнее · 50 шагов"),
        new(LocalImageModels.Fibo2Turbo, "Fibo 2.0 Turbo", "Быстрее · 4 шага"),
        new(LocalImageModels.Krea2Turbo, "Krea 2 Turbo", "Только текст · 8 шагов"),
        new(LocalImageModels.Moss, "MOSS-Image", "Только текст · 25 шагов"),
    ];

    // Контракт IImageGenerator: при model = null шов идёт на Qwen «качественно»
    // (LocalImageModels.Effective, Core/Services/ImageEditor/ILocalImageMedia.cs:111-118)
    string? IImageGenerator.DefaultModel => LocalImageModels.Quality;

    public LocalImageGenerator(ILocalImageMedia media, ILogger<LocalImageGenerator> logger)
    {
        _media = media;
        _logger = logger;
    }

    public async Task<ImageGenerationResult> GenerateManyAsync(
        string prompt, int count, string? model, CancellationToken ct = default,
        string? ownerId = null, string? projectId = null)
    {
        if (!Enabled || string.IsNullOrWhiteSpace(prompt)) return ImageGenerationResult.Empty;
        count = Math.Clamp(count, 1, 4);

        // Origin — метка происхождения прогона в реестре ComfyUI (LocalImageMediaAdapter
        // кладёт её в ComfyPromptLedger): вид — аватар персоны, источник — local-media.
        // SourceJobId здесь null: ticket (prompt_id ComfyUI) появляется только ПОСЛЕ
        // SubmitAsync (LocalImageMediaAdapter.cs:412-420), а LocalImageRequest неизменяем —
        // в момент отправки его ещё нет. Связь прогона с источником для аватаров и не нужна:
        // догоняющей очереди (ImageBackfillService) job-stor не нужен, повтор идёт заново.
        var request = new LocalImageRequest(
            LocalImageOp.Generate, prompt.Trim(), [], "1:1", count,
            Model: string.IsNullOrWhiteSpace(model) ? null : model.Trim(),
            Origin: new LocalJobOrigin(ownerId ?? "", null, "persona-avatar", "generate", false,
                ProjectId: projectId, Source: LocalJobOrigin.SourceLocalMedia));

        // Потолок ожидания: свой linked-токен, отмена вызывающего прекращает опрос раньше
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TotalTimeout);
        var token = timeout.Token;
        try
        {
            var submitted = await _media.SubmitAsync(request, token);
            if (submitted.Ticket is not { } ticket)
            {
                // Отказ или Busy (очередь занята, ComfyUI не ответил) — пустой результат:
                // инициалы, догонит ImageBackfillService
                _logger.LogWarning("local: ComfyUI не принял генерацию аватара ({Error})",
                    submitted.Error ?? "нет ticket");
                return ImageGenerationResult.Empty;
            }

            // Опрос до терминального состояния. Completed с файлами — отдаём;
            // Completed без файлов — пустой результат (инициалы). Queued/Running — ждём дальше;
            // Warning (стенд недоступен) не терминален: задача жива, решит потолок.
            // Лимит частоты шлюза (RetryAfterSeconds) — ждём названный срок, а не свой интервал:
            // пакет аватаров иначе выедает окно запросов и получает отказ на всём прогоне
            var delay = PollInterval;
            while (true)
            {
                await Task.Delay(delay, token);
                var poll = await _media.PollAsync(ticket, token);
                delay = poll.RetryAfterSeconds is int retryAfter and > 0
                    ? TimeSpan.FromSeconds(retryAfter)
                    : PollInterval;
                if (poll.State == LocalImageState.Failed)
                {
                    _logger.LogWarning("local: генерация аватара {Ticket} провалилась ({Error})",
                        ticket, poll.Error);
                    return ImageGenerationResult.Empty;
                }
                if (poll.State == LocalImageState.Completed)
                {
                    var images = poll.Files.Take(count)
                        .Select(f => new GeneratedImage(f.Bytes, f.ContentType))
                        .ToList();
                    if (images.Count == 0)
                    {
                        _logger.LogWarning("local: генерация аватара {Ticket} завершилась без картинок", ticket);
                        return ImageGenerationResult.Empty;
                    }
                    return new ImageGenerationResult(images, null);
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;      // отмена снаружи — не наша ошибка, пробрасываем (опрос прекращён)
        }
        catch (OperationCanceledException)
        {
            // Свой потолок, а не отмена вызывающего: инициалы, прогон догонит backfill
            _logger.LogWarning("local: генерация аватара не уложилась в потолок {Seconds}с",
                TotalTimeout.TotalSeconds);
            return ImageGenerationResult.Empty;
        }
        catch (Exception ex)
        {
            // Шов или стенд недоступен исключениями — пустой результат без исключения наружу
            _logger.LogWarning(ex, "Ошибка генерации аватара через локальные модели");
            return ImageGenerationResult.Empty;
        }
    }
}