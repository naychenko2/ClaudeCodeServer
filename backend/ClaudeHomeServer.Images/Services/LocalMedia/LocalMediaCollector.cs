namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Фоновый сбор результатов локальной генерации: агент мог закончить ход, не дождавшись
// видео, а файл всё равно должен появиться в проекте. Тумблер LocalMedia:Enabled читается
// живьём: выключенный сервер цикл не трогает ComfyUI вовсе. Здесь же — забывание старых задач
// и чистка их файлов в ComfyUI (LocalMediaCleanup), плюс вымет контекста съёмок видео (LocalVideoMediaAdapter.Sweep)
public sealed class LocalMediaCollector(LocalMediaService media, LocalMediaCleanup cleanup,
    ILogger<LocalMediaCollector> log, LocalVideoMediaAdapter? videos = null,
    // Режим поставщика (К5): в gateway/off ComfyUI на площадке нет — цикл молчит вовсе
    LocalMediaProviderSettingsStore? provider = null) : BackgroundService
{
    private readonly TaskCompletionSource _firstPass = new(TaskCreationOptions.RunContinuationsAsynchronously);

    // Первый проход цикла выполнен (с любым исходом): хук для тестов, чтобы не угадывать паузу
    internal Task FirstPass => _firstPass.Task;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            var options = media.Options;
            // Режим gateway/off: ComfyUI нет — не трогаем ни задачи, ни файлы его каталогов
            var comfyMode = provider is null || provider.Read().Mode == LocalMediaProviderSettings.ModeComfy;
            try
            {
                if (options.Enabled && comfyMode)
                {
                    await media.CollectPendingAsync(stoppingToken);
                    await media.SweepLoraTimeoutsAsync(stoppingToken);
                    cleanup.Run(options, DateTime.UtcNow);
                    // Контекст съёмок видео и их латенты — по таймеру, а не только при новой съёмке
                    videos?.Sweep();
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                log.LogWarning(ex, "Сбор результатов локальной генерации не удался — повторю позже");
            }

            _firstPass.TrySetResult();

            // Коллектор реже опроса агента: он страхует, а не ведёт
            var delay = TimeSpan.FromMilliseconds(Math.Clamp(options.PollIntervalMs * 3, 3000, 60000));
            try
            {
                await Task.Delay(delay, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }
}
