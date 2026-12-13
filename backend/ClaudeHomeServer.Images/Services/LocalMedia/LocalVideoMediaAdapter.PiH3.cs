using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// pi-H3 1.5 в шве ILocalVideoMedia (2026-12-10): тот же ComfyClient, очередь, отмена и реестр прогонов, что у H3, свой граф
// (ComfyWorkflows.PiH3Video). Только проверенный профиль A/B: 1344×768, 5 с, кадры A и B, звук. Без апскейла «Макс»:
// латенты съёмки не сохраняются, SubmitUpscaleAsync честно откажет. В каталог модель попадает только с тумблером
// LocalMedia:PiH3Enabled — узлы ComfyUI-piFlow и адаптер ставятся на стенд отдельно
public sealed partial class LocalVideoMediaAdapter
{
    // Замер A/B 10.12 на 3090 после /free: 77–84 с (медиана 79). В котировку — холодная цифра с запасом
    internal const int PiH3EtaSeconds = 90;

    // Установка — по тумблеру каждой модели отдельно: pi-H3 и SANA-Video 2.5 независимы
    public bool Installed(string model)
    {
        var options = LocalMediaOptions.Read(config);
        return (LocalVideoModels.IsPiH3(model) && options.PiH3Enabled)
            || (LocalVideoModels.IsSana25(model) && options.Sana25Enabled);
    }

    private static int? PiH3Eta(LocalVideoRequest request) =>
        request.Seconds == ComfyWorkflows.PiH3Seconds ? PiH3EtaSeconds : null;

    private async Task<LocalVideoSubmitted> SubmitPiH3Async(LocalVideoRequest request, LocalMediaOptions options, CancellationToken ct)
    {
        if (!options.PiH3Enabled) return LocalVideoSubmitted.Fail("pi-H3 1.5 не установлена на локальной видеокарте.");
        var prompt = (request.Prompt ?? "").Trim();
        if (prompt.Length == 0) return LocalVideoSubmitted.Fail("Нужен запрос — что происходит в кадре.");
        if (prompt.Length > ComfyWorkflows.MaxPromptLength)
            return LocalVideoSubmitted.Fail($"Запрос длиннее {ComfyWorkflows.MaxPromptLength} символов.");
        if (request.Seconds != ComfyWorkflows.PiH3Seconds)
            return LocalVideoSubmitted.Fail($"pi-H3 1.5 проверена только на ролике {ComfyWorkflows.PiH3Seconds} секунд.");
        if (request.FirstFrame is not { Length: > 0 } || request.LastFrame is not { Length: > 0 })
            return LocalVideoSubmitted.Fail("pi-H3 1.5 проверена только с двумя кадрами: нужны и первый, и последний.");

        LocalMediaService.InputFile first, last;
        try
        {
            first = LocalMediaService.CheckInput(request.FirstFrame, FirstSlot, FirstSlot, LocalMediaService.MediaKind.Image);
            last = LocalMediaService.CheckInput(request.LastFrame, LastSlot, LastSlot, LocalMediaService.MediaKind.Image);
        }
        catch (LocalMediaInputException ex)
        {
            return LocalVideoSubmitted.Fail(ex.Message);
        }

        var queue = await images.QueueLengthAsync(ct);
        if (queue is null)
            return LocalVideoSubmitted.Fail("ComfyUI не отвечает. Попробуйте позже или выберите другого поставщика.", busy: true);
        if (queue >= options.MaxComfyQueue)
            return LocalVideoSubmitted.Fail($"Очередь локальной видеокарты занята ({queue} задач). "
                + "Попробуйте позже или выберите другого поставщика.", busy: true);

        var id = IdPrefix + Guid.NewGuid().ToString("N");
        var seed = request.Seed is >= 0 ? request.Seed.Value : Random.Shared.NextInt64(1, 1L << 50);
        try
        {
            var firstName = await comfy.UploadImageAsync(first.Bytes, $"{id}-in1{first.Extension}", ct);
            var lastName = await comfy.UploadImageAsync(last.Bytes, $"{id}-last{last.Extension}", ct);
            var graph = ComfyWorkflows.PiH3Video(firstName, lastName, prompt, seed, $"{ComfyWorkflows.OutputFolder}/{id}");
            var queued = await comfy.QueuePromptAsync(graph, ct);
            var size = ComfyWorkflows.PiH3Size;
            var details = new LocalRunDetails(LocalVideoModels.PiH3, prompt, new LocalRunParams(
                Width: size.Width, Height: size.Height, DurationSec: ComfyWorkflows.PiH3Seconds,
                Frames: ComfyWorkflows.FramesFor(ComfyWorkflows.PiH3Seconds), Steps: 2, Seed: seed));
            ledger?.Register(queued.PromptId, request.Origin, PiH3EtaSeconds, details);
            Sweep();
            // Контекст съёмки — ради уборки входов и mp4 по TTL; латентов нет, поэтому увеличение «Макс» недоступно
            _shots[queued.PromptId] = new Shot(id, prompt, firstName, lastName, size, ComfyWorkflows.PiH3Seconds, seed, Now, request.Origin);
            return new LocalVideoSubmitted(queued.PromptId, queue, PiH3EtaSeconds, null);
        }
        catch (ComfyException ex)
        {
            log.LogWarning("ComfyUI не принял задачу pi-H3: {Error}", ex.Message);
            return LocalVideoSubmitted.Fail(ex.Message, busy: true);
        }
    }
}
