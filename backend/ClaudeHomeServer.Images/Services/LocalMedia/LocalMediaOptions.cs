namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Настройки локальной генерации через ComfyUI (секция LocalMedia). Машинные значения —
// только в appsettings.Local.json: по умолчанию сервер выключен, и инстанс без своей GPU
// о нём не узнаёт. Читаются ЖИВЬЁМ на каждый вызов (IConfiguration с reloadOnChange):
// включение не требует рестарта, а конфиг хода меняется штатно, со сменой сигнатуры.
public sealed class LocalMediaOptions
{
    public const string Section = "LocalMedia";

    public bool Enabled { get; set; }

    // Бэкенд ходит только на loopback: ComfyUI слушает без авторизации
    public string ComfyUrl { get; set; } = "http://127.0.0.1:8188";

    // Незавершённых задач одного владельца одновременно: GPU одна на всех
    public int MaxQueuedPerOwner { get; set; } = 2;

    // Общий потолок очереди ComfyUI (идущая + ждущие, включая чужие прогоны стенда):
    // выше — честный отказ, а не задача, которая ждёт полчаса
    public int MaxComfyQueue { get; set; } = 4;

    // Видео длиннее — десятки минут GPU (15 с ≈ 30 мин), в первой версии не даём
    public int MaxVideoSeconds { get; set; } = 10;

    // Ускоренный режим видео (sol-attn, режим AS бенча), когда агент не передал fast явно.
    // По замеру d653be60: картинка та же на глаз, в 1,4–1,6 раза быстрее; меняет тайминг
    // движения, поэтому для точного повтора ролика по seed нужен fast=false
    public bool VideoFastDefault { get; set; } = true;

    // Донастройка апскейла до 1440p: single — одним проходом, tiled — тайлами (MMH3SplitUpscale).
    // 2K идёт только тайлами. По замеру d653be60 tiled быстрее (915 с против 1065) при той же
    // картинке, а single влезает в видеопамять впритык
    public string Upscale1440Mode { get; set; } = "tiled";

    public bool Upscale1440Tiled => string.Equals(Upscale1440Mode?.Trim(), "tiled", StringComparison.OrdinalIgnoreCase);

    // Период опроса /history ожиданием и фоновым коллектором
    public int PollIntervalMs { get; set; } = 3000;

    // Сколько дней помнить завершённые задачи (файлы в проекте остаются)
    public int JobRetentionDays { get; set; } = 7;

    // Хостовые каталоги input и output ComfyUI — для чистки наших промежуточных файлов
    // (входы задач, копии результатов, латенты). Пусто хотя бы одно — чистка выключена
    public string ComfyInputDir { get; set; } = "";
    public string ComfyOutputDir { get; set; } = "";

    // Аудио: на стенде стоят узел CcsAudioWorker и venv моделей (deploy/comfyui/audio). Без них
    // граф ComfyUI не примет — тумблер отдельный, чтобы машина без аудиостека честно отказывала
    public bool AudioEnabled { get; set; }

    // Потолок длины входного звука, с: стемы, смена голоса, MIDI, распознавание
    public int MaxAudioInputSeconds { get; set; } = 600;

    // Обучение LoRA персонажа (ADR-026): узел CcsAudioWorker с семейством lora на GPU-машине.
    // Выключено по умолчанию — карта на ≈2 ч уходит одному владельцу
    public bool LoraTrainEnabled { get; set; }

    // Старт обучения до первого шага (загрузка моделей, кэш латентов), с: замер 1г — 97–125 с (ADR-026)
    public int LoraTrainStartSeconds { get; set; } = 150;
    // Потолок «отмена запрошена, но не подтверждена», мин: дальше задача переводится в Failed cancel_timeout,
    // но только если ComfyUI доступен и подтверждает, что она не идёт
    public int LoraCancelTimeoutMinutes { get; set; } = 30;
    // Потолок обучения: потолок узла воркера 240 мин + запас; дольше — прерываем и помечаем timeout
    public int LoraTrainTimeoutMinutes { get; set; } = 270;

    // Необязательные модели — только ручной выбор, «Авто» их не берёт. Без установки на стенде граф ComfyUI не примет,
    // поэтому тумблеры отдельные и выключены по умолчанию: выключенная модель в каталог не попадает вовсе.
    // pi-H3 1.5: узлы ComfyUI-piFlow и адаптер DWD в loras (A/B 10.12); Ideogram NF4 и BEN3 — семейства ideogram и ben3
    // воркера CcsAudioWorker (свой venv и веса, deploy/comfyui/audio/README.md)
    public bool PiH3Enabled { get; set; }
    public bool IdeogramNf4Enabled { get; set; }
    public bool Ben3Enabled { get; set; }

    // SANA-Video 2.5 (SANA-2, экспериментальная): узел ComfyUI-SANA-Video-2.5 и веса из закреплённого
    // каталога /home/an/sana25-254b252d/assets ставятся на стенд отдельно (ведомость — manifest.json эталона SANA-1).
    // Съёмка только по тексту: 1344×768, 5 с, 24 кадра/с, 4 шага
    public bool Sana25Enabled { get; set; }

    public bool CleanupEnabled => !string.IsNullOrWhiteSpace(ComfyInputDir) && !string.IsNullOrWhiteSpace(ComfyOutputDir);

    public static LocalMediaOptions Read(IConfiguration config)
    {
        var options = new LocalMediaOptions();
        config.GetSection(Section).Bind(options);
        return options;
    }

    public static bool IsEnabled(IConfiguration config) =>
        config.GetValue($"{Section}:Enabled", false);
}
