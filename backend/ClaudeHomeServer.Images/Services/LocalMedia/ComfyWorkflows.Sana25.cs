using System.Text.Json.Nodes;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// SANA-Video 2.5 (Yebisu FineQuant w6a8) — экспериментальная локальная видеомодель, только ручной выбор (SANA-2).
// Эталон — исполненный граф стенда Video (/home/an/sana25-etalon/sana25_1344x768.json, SANA-1): съёмка
// только по тексту, 1344×768, 5 с, 24 кадра/с, 4 шага, звук генерирует сам сэмплер (выход AUDIO у узла 3).
// Узел ComfyUI-SANA-Video-2.5 и веса ставятся на стенд отдельно; имена — константы ведомости
// (manifest.json эталона, 0 расхождений с upstream).
//
// Лицензия: «MiniMax H3 + LTX-2: коммерция до $10 млн выручки, вне ЕС/UK/KR/US». Оговорка (R-SANA-1):
// лицензия зеркала видео-VAE Efficient-Large-Model/LTX-2.3-Diffusers не указана, совпадение его весов
// с LTX-2 от Lightricks не доказано — вывод по NVlabs docs/sana_video25.md транзитивный (SANA-1, c1).
//
// Порядок перед заданием (R-SANA-1, риск 3, дефект 1b6acae3): узел грузит модель сам (nodes.py load_model)
// мимо comfy.model_management и выгрузить её потом не сможет, пик ~23 ГиБ из 24 (замер SANA-1:
// 22 979 МиБ), а модели прошлых графов ComfyUI перед ним не выгружает. Поэтому адаптер сам зовёт
// POST /free перед постановкой (LocalVideoMediaAdapter.Sana25.cs): ComfyUI потребляет флаг между
// заданиями, чужое задание не прерывает. Арбитр освобождает VRAM лишь перед возвратом карты LLM,
// страж — только на изолированном стенде (:8191); в общей очереди их не будет.
public static partial class ComfyWorkflows
{
    // Ведомость SANA-1: имена весов в закреплённом каталоге, не репозитории HF
    public const string Sana25Model = "sana_video_2.5_fewstep_yebisu_w6a8.safetensors";
    public const string Sana25TextEncoder = "qwen3_vl_4b_sana25_yebisu_int8.safetensors";

    // Значения audio_vae_source и video_vae_source закреплены этим путём: входы принимают любой путь
    // или репозиторий HF (nodes.py from_pretrained), значение от клиента или репо — дорога к сетевой
    // загрузке. Токенизатор без каталога qwen25_tokenizer откатывается на Qwen/Qwen3-VL-4B-Instruct —
    // в шаблоне таких значений нет (стенд офлайн: HF_HUB_OFFLINE=1)
    public const string Sana25AssetsDir = "/home/an/sana25-254b252d/assets";

    // Проверенный профиль SANA-1: только он и гарантирован
    public const int Sana25Seconds = 5;
    public const int Sana25Steps = 4;
    public const int Sana25MaxLength = 1024;
    // Кадры считает сам узел по duration × fps; сетка 17k+5 (FramesFor) — территория H3, здесь не применяется
    public const int Sana25Frames = 120;
    public static readonly (int Width, int Height) Sana25Size = (1344, 768);

    // Съёмка только по тексту: узлов загрузки кадров в графе нет, prompt — единственный внешний текст
    public static JsonObject Sana25Video(string prompt, long seed, string filenamePrefix)
    {
        var (width, height) = Sana25Size;
        return new JsonObject
        {
            ["1"] = Node("SANAVideo25ModelLoader", new JsonObject
            {
                ["model_name"] = Sana25Model,
                ["offload_mode"] = "gpu_resident",
            }),
            ["2"] = Node("SANAVideo25TextEncode", new JsonObject
            {
                ["text_encoder_name"] = Sana25TextEncoder,
                ["prompt"] = prompt,
                ["max_length"] = Sana25MaxLength,
            }),
            ["3"] = Node("SANAVideo25Sampler", new JsonObject
            {
                ["sana25_model"] = Link("1"),
                ["cond"] = Link("2"),
                ["width"] = width,
                ["height"] = height,
                ["duration"] = Sana25Seconds,
                ["fps"] = VideoFps,
                ["steps"] = Sana25Steps,
                ["seed"] = seed,
                ["audio_vae_source"] = Sana25AssetsDir,
            }),
            // Выходы сэмплера: 0 — видео-латент, 1 — аудио (output_name ["video_latent", "audio"])
            ["4"] = Node("SANAVideo25VAEDecode", new JsonObject
            {
                ["video_latent"] = Link("3"),
                ["video_vae_source"] = Sana25AssetsDir,
                ["tiled"] = true,
            }),
            ["5"] = Node("CreateVideo", new JsonObject
            {
                ["images"] = Link("4"),
                ["audio"] = Link("3", 1),
                ["fps"] = VideoFps,
            }),
            // MP4/H264 — проверенный профиль SANA-1 (ffprobe: H264 High, AAC LC 32 кГц стерео)
            ["6"] = Node("SaveVideo", new JsonObject
            {
                ["video"] = Link("5"),
                ["filename_prefix"] = filenamePrefix,
                ["format"] = "mp4",
                ["format.codec"] = "h264",
                ["format.codec.encoding"] = "auto",
            }),
        };
    }
}