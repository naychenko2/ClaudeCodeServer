using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// SANA-Video 2.5 в шве ILocalVideoMedia (SANA-2): тот же ComfyClient, общая очередь MaxComfyQueue,
// отмена и реестр прогонов, что у остальных, свой граф (ComfyWorkflows.Sana25Video). Съёмка только
// по тексту: любой непустой кадр отклоняется ДО постановки в очередь. Без апскейла «Макс»: латентов
// у съёмки нет, SubmitUpscaleAsync честно откажет. В каталог модель попадает только с тумблером
// LocalMedia:Sana25Enabled — узел и веса ставятся на стенд отдельно (SANA-1)
public sealed partial class LocalVideoMediaAdapter
{
    // Замер SANA-1 на 3090 (холодный кэш Triton): 66,75 с исполнения, 73,7 с от отправки до готовности.
    // В котировку — холодная цифра с запасом
    internal const int Sana25EtaSeconds = 80;

    private static int? SanaEta(LocalVideoRequest request) =>
        request.Seconds == ComfyWorkflows.Sana25Seconds ? Sana25EtaSeconds : null;

    private async Task<LocalVideoSubmitted> SubmitSana25Async(LocalVideoRequest request, LocalMediaOptions options, CancellationToken ct)
    {
        if (!options.Sana25Enabled) return LocalVideoSubmitted.Fail("SANA-Video 2.5 не установлена на локальной видеокарте.");
        var prompt = (request.Prompt ?? "").Trim();
        if (prompt.Length == 0) return LocalVideoSubmitted.Fail("Нужен запрос — что происходит в кадре.");
        if (prompt.Length > ComfyWorkflows.MaxPromptLength)
            return LocalVideoSubmitted.Fail($"Запрос длиннее {ComfyWorkflows.MaxPromptLength} символов.");
        if (request.Seconds != ComfyWorkflows.Sana25Seconds)
            return LocalVideoSubmitted.Fail($"SANA-Video 2.5 проверена только на ролике {ComfyWorkflows.Sana25Seconds} секунд.");
        var sizeKey = string.IsNullOrWhiteSpace(request.Size) ? "full" : request.Size.Trim();
        if (!string.Equals(sizeKey, "full", StringComparison.OrdinalIgnoreCase))
            return LocalVideoSubmitted.Fail("SANA-Video 2.5 проверена только в размере full (1344×768).");
        // Съёмка только по тексту: «кадров нет» — пустой FirstFrame или null-LastFrame.
        // Непустая ссылка на LastFrame (даже new byte[0]) — попытка подать кадр, отказ
        if (request.FirstFrame is { Length: > 0 } || request.LastFrame is not null)
            return LocalVideoSubmitted.Fail("SANA-Video 2.5 снимает только по тексту: кадры не нужны.");

        var queue = await images.QueueLengthAsync(ct);
        if (queue is null)
            return LocalVideoSubmitted.Fail("ComfyUI не отвечает. Попробуйте позже или выберите другого поставщика.", busy: true);
        if (queue >= options.MaxComfyQueue)
            return LocalVideoSubmitted.Fail($"Очередь локальной видеокарты занята ({queue} задач). "
                + "Попробуйте позже или выберите другого поставщика.", busy: true);

        // Узел грузит DiT и энкодер сам, мимо comfy.model_management (nodes.py load_model), пик ~23 ГиБ
        // из 24 (замер SANA-1: 22 979 МиБ), а модели прошлых графов ComfyUI перед ним не выгружает —
        // освобождаем VRAM до постановки (дефект 1b6acae3). ComfyUI обрабатывает /free между
        // заданиями: флаг потребляется, когда не идёт ни одного прогона, чужое задание не прерывает.
        // Сбой /free съёмку не роняет: предупреждение в лог и продолжение; ошибка постановки — как раньше
        try
        {
            await comfy.FreeAsync(ct);
        }
        catch (ComfyException ex)
        {
            log.LogWarning("Не удалось выгрузить VRAM ComfyUI перед заданием SANA-Video 2.5: {Error}. Съёмка продолжается.", ex.Message);
        }

        var id = IdPrefix + Guid.NewGuid().ToString("N");
        var seed = request.Seed is >= 0 ? request.Seed.Value : Random.Shared.NextInt64(1, 1L << 50);
        try
        {
            var graph = ComfyWorkflows.Sana25Video(prompt, seed, $"{ComfyWorkflows.OutputFolder}/{id}");
            var queued = await comfy.QueuePromptAsync(graph, ct);
            var size = ComfyWorkflows.Sana25Size;
            var details = new LocalRunDetails(LocalVideoModels.Sana25, prompt, new LocalRunParams(
                Width: size.Width, Height: size.Height, DurationSec: ComfyWorkflows.Sana25Seconds,
                Frames: ComfyWorkflows.Sana25Frames, Steps: ComfyWorkflows.Sana25Steps, Seed: seed));
            ledger?.Register(queued.PromptId, request.Origin, Sana25EtaSeconds, details);
            Sweep();
            // Контекст съёмки — ради уборки mp4 по TTL (входов нет, латентов нет): имя копий строится
            // из id, RememberOutput кладёт точный путь mp4 в Shot.Outputs
            _shots[queued.PromptId] = new Shot(id, prompt, "", null, size, ComfyWorkflows.Sana25Seconds, seed, Now, request.Origin);
            return new LocalVideoSubmitted(queued.PromptId, queue, Sana25EtaSeconds, null);
        }
        catch (ComfyException ex)
        {
            log.LogWarning("ComfyUI не принял задачу SANA-Video 2.5: {Error}", ex.Message);
            return LocalVideoSubmitted.Fail(ex.Message, busy: true);
        }
    }
}