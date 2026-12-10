using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.ImageEditor.Versioning;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Ideogram 4.6 Dev NF4 и BEN3 в шве ILocalImageMedia (2026-12-10): модели вне venv ComfyUI идут воркером в своём venv через
// узел CcsAudioWorker — та же общая очередь GPU, отмена (/interrupt снимает группу процессов воркера), реестр прогонов и
// чистка входов, что у графов. Только ручной выбор: в каталоге — при тумблерах LocalMedia:IdeogramNf4Enabled и
// LocalMedia:Ben3Enabled, шлюз площадки этих моделей не знает (LocalImageModels.IsKnown). Облака за спиной нет: отказ
// воркера — честная ошибка запуска. Ideogram берёт промпт как есть, Magic Prompt воркер не загружает
public sealed partial class LocalImageMediaAdapter
{
    // Замер A/B 10.12 (3090): процесс NF4 — ≈17 с на импорт и загрузку 11 ГБ весов, затем ≈10 с на картинку 768², правка ≈13 с.
    // BEN3 на CPU — 12,9 с на PNG вместе с загрузкой ONNX. Каждый запуск — новый процесс воркера
    internal const int IdeogramGenerateEtaSeconds = 30;
    internal const int IdeogramEditEtaSeconds = 35;
    internal const int Ben3EtaSeconds = 15;

    // Потолки процесса воркера на узле (timeout_minutes): с запасом к замеру, чтобы зависший процесс не держал очередь GPU
    private const int IdeogramTimeoutMinutes = 10;
    private const int Ben3TimeoutMinutes = 5;

    public bool Installed(string model)
    {
        if (!Configured) return false;
        var options = LocalMediaOptions.Read(config);
        return LocalImageModels.IsIdeogram(model) ? options.IdeogramNf4Enabled
            : LocalImageModels.IsBen3(model) && options.Ben3Enabled;
    }

    private static int? WorkerEta(LocalImageOp op, string? model) => model switch
    {
        LocalImageModels.Ben3 => Ben3EtaSeconds,
        LocalImageModels.IdeogramNf4 => op == LocalImageOp.Generate ? IdeogramGenerateEtaSeconds : IdeogramEditEtaSeconds,
        _ => null,
    };

    private async Task<LocalImageSubmitted> SubmitWorkerAsync(LocalImageRequest request, string prompt, LocalMediaOptions options,
        CancellationToken ct)
    {
        var model = request.Model!;
        if (!Installed(model))
            return LocalImageSubmitted.Fail(LocalImageModels.IsBen3(model)
                ? "BEN3 не установлена на локальной видеокарте."
                : "Ideogram 4.6 NF4 не установлена на локальной видеокарте (воркер, веса или принятая лицензия).");
        var images = request.Images ?? [];
        // Только проверенный профиль: ни масок, ни полей, ни кропа, ни LoRA и фото персонажа — честный отказ, а не подмена моделью
        if (request.EraseMask is not null || request.KeepMask is not null || request.VeilMask is not null || request.Crop is not null
            || request.Pad is not null || request.Lora is not null || request.FaceReferences is { Count: > 0 }
            || request.Vgl is not null || request.VglChange is not null || request.KreaStyle is not null || request.StyleReference)
            return LocalImageSubmitted.Fail(LocalImageModels.IsBen3(model)
                ? "BEN3 только убирает фон целиком: маски и образцы ей не нужны."
                : "Ideogram 4.6 NF4 проверена только на генерации по тексту и правке одной картинки словами — без масок, образцов и персонажа.");

        string op;
        JsonObject parameters;
        int timeout, eta;
        var seed = request.Seed is >= 0 ? request.Seed.Value : Random.Shared.NextInt64(1, 1L << 31);
        if (LocalImageModels.IsBen3(model))
        {
            if (request.Op != LocalImageOp.Edit || images.Count != 1)
                return LocalImageSubmitted.Fail("Для удаления фона нужна ровно одна картинка.");
            (op, parameters, timeout, eta) = (ComfyWorkflows.WorkerBen3, new JsonObject(), Ben3TimeoutMinutes, Ben3EtaSeconds);
        }
        else
        {
            if (prompt.Length == 0) return LocalImageSubmitted.Fail("Нужен запрос — что нарисовать или изменить.");
            parameters = new JsonObject { ["prompt"] = prompt, ["seed"] = seed };
            switch (request.Op)
            {
                case LocalImageOp.Generate when images.Count == 0:
                    // Проверенный профиль генерации — 768×768; другие размеры A/B не прошли
                    parameters["width"] = ComfyWorkflows.IdeogramSize.Width;
                    parameters["height"] = ComfyWorkflows.IdeogramSize.Height;
                    eta = IdeogramGenerateEtaSeconds;
                    break;
                case LocalImageOp.Edit when images.Count == 1:
                    // Воркер вписывает исходник в проверенные 768 по большей стороне (сетка 32) — больше A/B не мерил
                    eta = IdeogramEditEtaSeconds;
                    break;
                default:
                    return LocalImageSubmitted.Fail("Ideogram 4.6 NF4: генерация — без картинок, правка — ровно одна картинка.");
            }
            (op, timeout) = (ComfyWorkflows.WorkerIdeogram, IdeogramTimeoutMinutes);
        }

        ComfyQueueState queue;
        try
        {
            queue = await comfy.GetQueueAsync(ct);
            Remember(alive: true);
        }
        catch (ComfyException ex)
        {
            Remember(alive: false);
            return LocalImageSubmitted.Fail($"{ex.Message}. Попробуйте позже или выберите другого поставщика.", busy: true);
        }
        if (queue.Length >= options.MaxComfyQueue)
            return LocalImageSubmitted.Fail($"Очередь локальной видеокарты занята ({queue.Length} задач). "
                + "Попробуйте позже или выберите другого поставщика.", busy: true);

        var id = Guid.NewGuid().ToString("N");
        var jobId = LocalMediaService.JobIdPrefix + id;
        var uploaded = new List<string>();
        string? promptId = null;
        try
        {
            var names = new List<string>();
            for (var k = 0; k < images.Count; k++)
            {
                var ext = ImageFormatSniffer.DetectExtension(images[k]);
                if (ext is null) return LocalImageSubmitted.Fail($"Картинка {k + 1} — не PNG, JPEG или WebP.");
                if (images[k].Length > LocalMediaService.MaxInputBytes)
                    return LocalImageSubmitted.Fail($"Картинка {k + 1} больше {LocalMediaService.MaxInputBytes / 1024 / 1024} МБ.");
                names.Add(await UploadTrackedAsync(uploaded, images[k], $"{jobId}-in{k + 1}{ext}", ct));
            }
            // Префикс файлов воркера — ie_{id}: результат ляжет в output/ccs-local-media рядом с картинками графов редактора
            var graph = ComfyWorkflows.AudioWorker(op, parameters, names, OutputStem + id, timeout);
            var queued = await comfy.QueuePromptAsync(graph, ct);
            promptId = queued.PromptId;
            var details = new LocalRunDetails(model, LocalImageModels.IsBen3(model) ? "" : request.Prompt ?? "",
                new LocalRunParams(Count: 1, Seed: LocalImageModels.IsBen3(model) ? null : (long?)seed));
            ledger?.Register(queued.PromptId, request.Origin, eta, details);
            return new LocalImageSubmitted(queued.PromptId, queue.Length, eta, null);
        }
        catch (ComfyException ex)
        {
            log.LogWarning("ComfyUI не принял задачу воркера {Model}: {Error}", model, ex.Message);
            return LocalImageSubmitted.Fail(ex.Message, busy: true);
        }
        finally
        {
            // Принятая задача ещё стоит в очереди и читает входы — чистка ждёт; непринятая — убирается сразу
            RegisterInputs(jobId, uploaded, promptId is null ? null : SubmitCleanupDelay);
        }
    }
}
