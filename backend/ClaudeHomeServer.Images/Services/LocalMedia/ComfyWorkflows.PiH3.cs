using System.Text.Json.Nodes;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// pi-H3 1.5 (Lakonik, 2-step DWD, int8 ConvRot) — четвёртая локальная видеомодель, только ручной выбор (2026-12-10).
// Эталон — графы A/B стенда Video (~/video-ab-b38422c7/graphs/pi-s{1,2,3}.json) по документации ComfyUI-piFlow
// (docs/piH3.md, f259c78d): веса H3 fl2va + адаптер DWD («Load LakonLab Adapter»), сдвиг сигм, Spark Attention ядра
// ComfyUI 0.48 (keep 20 %), планировщик pi-Flow на 2 шага, видео декодирует узел «DWD Decode». Проверено только
// 1344×768, 124 кадра (≈5,2 с), кадры A и B, звук — другие размеры, длины и съёмка без кадра B не даются.
public static partial class ComfyWorkflows
{
    public const string PiH3Adapter = "pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors";
    public const int PiH3Seconds = 5;
    public static readonly (int Width, int Height) PiH3Size = (1344, 768);

    // firstFrame и lastFrame — имена картинок в input ComfyUI; оба обязательны (проверенный профиль)
    public static JsonObject PiH3Video(string firstFrame, string lastFrame, string prompt, long seed, string filenamePrefix)
    {
        var (width, height) = PiH3Size;
        return new JsonObject
        {
            ["unet"] = Node("UNETLoader", new JsonObject { ["unet_name"] = H3Fl2va, ["weight_dtype"] = "default" }),
            ["clip"] = H3ClipLoader(),
            ["vvae"] = Node("VAELoader", new JsonObject { ["vae_name"] = H3VideoVae }),
            ["avae"] = Node("VAELoader", new JsonObject { ["vae_name"] = H3AudioVae }),
            ["img"] = Node("LoadImage", new JsonObject { ["image"] = firstFrame }),
            ["img_last"] = Node("LoadImage", new JsonObject { ["image"] = lastFrame }),
            ["i2v"] = Node("MiniMaxH3ImageToVideo", new JsonObject
            {
                ["clip"] = Link("clip"),
                ["vae"] = Link("vvae"),
                ["prompt"] = prompt,
                ["width"] = width,
                ["height"] = height,
                ["length"] = FramesFor(PiH3Seconds),
                ["first_frame"] = Link("img"),
                ["last_frame"] = Link("img_last"),
            }),
            ["adapter"] = Node("Load LakonLab Adapter", new JsonObject
            {
                ["model"] = Link("unet"),
                ["adapter_name"] = PiH3Adapter,
                ["adapter_strength"] = 1.0,
            }),
            ["shift"] = Node("MiniMaxH3SigmaShift", new JsonObject
            {
                ["model"] = Link("adapter"),
                ["shift_video"] = 12,
                ["shift_audio"] = 3,
            }),
            ["sparse"] = Node("BlockSparseAttention", new JsonObject
            {
                ["model"] = Link("shift"),
                ["selection"] = "spark-attn",
                ["start_percent"] = 0.0,
                ["end_percent"] = 1.0,
                ["dense_blocks"] = "",
                ["min_tokens"] = 12288,
                ["extra_tokens"] = 0,
                ["sink_conditioning"] = "exact_kv_and_rows",
                ["verbose"] = false,
                ["selection.keep_percent"] = 20.0,
            }),
            ["sampler_guider"] = Node("BasicGuider", new JsonObject { ["model"] = Link("sparse"), ["conditioning"] = Link("i2v") }),
            ["sampler_sched"] = Node("pi-Flow Scheduler", new JsonObject
            {
                ["model"] = Link("sparse"),
                ["steps"] = 2,
                ["min_raw_t"] = 0.0,
                ["max_raw_t"] = 1.0,
                ["final_step_size_scale"] = 0.5,
            }),
            ["sampler_ksel"] = Node("KSamplerSelect", new JsonObject { ["sampler_name"] = "euler" }),
            ["sampler_noise"] = Node("RandomNoise", new JsonObject { ["noise_seed"] = seed }),
            ["sampler"] = Node("SamplerCustomAdvanced", new JsonObject
            {
                ["noise"] = Link("sampler_noise"),
                ["guider"] = Link("sampler_guider"),
                ["sampler"] = Link("sampler_ksel"),
                ["sigmas"] = Link("sampler_sched"),
                ["latent_image"] = Link("i2v", 1),
            }),
            ["vdec"] = Node("DWD Decode", new JsonObject { ["samples"] = Link("sampler") }),
            ["adec"] = Node("VAEDecodeAudio", new JsonObject { ["samples"] = Link("sampler"), ["vae"] = Link("avae") }),
            ["video"] = Node("CreateVideo", new JsonObject
            {
                ["images"] = Link("vdec"),
                ["fps"] = VideoFps,
                ["audio"] = Link("adec"),
            }),
            ["save"] = Node("SaveVideo", new JsonObject
            {
                ["video"] = Link("video"),
                ["filename_prefix"] = filenamePrefix,
                ["format"] = "auto",
                ["format.codec"] = "auto",
            }),
        };
    }

    // Операции воркера для картинок (узел CcsAudioWorker, семейства ideogram и ben3): PNG приходит, как у остальных операций
    // узла, в ui.audio — ComfyClient собирает файлы результата со всех ключей
    public const string WorkerIdeogram = "image_ideogram";
    public const string WorkerBen3 = "remove_bg_ben3";

    // Ideogram 4.6 Dev NF4: проверенный профиль генерации — 768×768, пресет V4_6_TURBO_12 (12 шагов)
    public static readonly (int Width, int Height) IdeogramSize = (768, 768);
}
