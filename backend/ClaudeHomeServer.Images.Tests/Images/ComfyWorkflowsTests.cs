using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Images.LocalMedia;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Шаблоны графов ComfyUI сверяются с рабочими скриптами стенда по ключевым нодам:
// разошедшийся шаблон — это либо упавшая задача, либо тихо другая модель/настройка
public class ComfyWorkflowsTests
{
    // Все классы нод, которые вообще могут оказаться в графе. Новый класс — осознанное
    // решение: через custom nodes граф умеет читать и писать файлы хоста
    private static readonly HashSet<string> AllowedClasses =
    [
        "UNETLoaderMultiGPU", "CLIPLoaderMultiGPU", "VAELoader", "TextEncodeQwenImage21", "EmptyLatentImage",
        "KSampler", "VAEDecode", "SaveImage", "LoadImage", "UltralyticsDetectorProvider", "FaceDetailer",
        "UNETLoader", "LoraLoaderModelOnly", "SelectModelDevice", "PathchSageAttentionKJ", "H3MultiStream",
        "CLIPLoader", "SelectCLIPDevice", "H3MSTextEncoderCache", "SelectVAEDevice", "H3MSVAESplitDecode",
        "MiniMaxH3ImageToVideo", "BasicGuider", "BasicScheduler", "KSamplerSelect", "RandomNoise",
        "SamplerCustomAdvanced", "VAEDecodeAudio", "CreateVideo", "SaveVideo", "H3MSGPUSet", "BlockSparseAttention",
        "LTXVSeparateAVLatent", "SaveLatent", "LoadLatent", "MinimaxH3LatentUpscaler3D", "LTXVConcatAVLatent",
        "ManualSigmas", "MMH3TemporalSplitParamsV10", "MMH3SpatialSplitParamsV10", "MMH3SplitUpscale",
        "ModelPatchLoader", "LoadVideo", "GetVideoComponents", "LoadImageMask", "MiniMaxH3FunControlNetApply",
        "MiniMaxH3ReferenceToVideo", "LoadAudio", "GrowMask", "MaskToImage", "ImageBlur", "ImageToMask",
        "ImageFromBatch", "ImageCompositeMasked", "ImageCrop", "ImageScale", "CropMask",
        // Аудио (ADR-020): музыка нативными нодами, остальное — узел CcsAudioWorker
        "ModelSamplingAuraFlow", "DualCLIPLoader", "TextEncodeAceStepAudio1.5", "ConditioningZeroOut",
        "EmptyAceStep1.5LatentAudio", "SaveAudioMP3", "CheckpointLoaderSimple", "YuE2GenerateABC", "YuE2GenerateMusic",
        "EmptyYuE2LatentAudio", "PreviewAny", "MiniMaxMusic3TextEncode", "EmptyMiniMaxMusic3LatentAudio",
        "VAEDecodeAudioTiled", "CcsAudioWorker", "AudioEncoderLoader", "SheetSage2AudioToABC", "CcsFaceSimilarity",
        "CcsFaceDetect",
        // pi-H3 1.5 (задача ececa8be): узлы ComfyUI-piFlow и сдвиг сигм H3 из ComfyUI 0.48
        "Load LakonLab Adapter", "MiniMaxH3SigmaShift", "pi-Flow Scheduler", "DWD Decode",
        // FLUX 3 Klein (2026-10-22): апсемплер промпта и диффузия по графам BFL — файлов хоста не касаются
        "ModelSamplingFlux", "CLIPTextEncode", "EmptyFlux2LatentImage", "ReferenceMultiLatent", "TextGenerate",
        "StringFormat", "BatchImagesNode",
        // Персонаж на Klein (2026-10-22): образцы для апсемплера ужимаются
        "ImageScaleToTotalPixels",
        // MiniMax-H3-Image (2026-11-11): узел условий из ComfyUI 0.45 и пачка вариантов
        "MiniMaxH3ImageConditioning", "RepeatLatentBatch",
        // Fibo 2.0 (2026-11-12): узел условий из ComfyUI 0.45
        "TextEncodeFibo2", "EmptyLatentImage",
        // Стили Krea 2 (Ш4): «стиль по образцу» по шаблону ComfyUI
        "TextEncodeQwenImageEditPlus", "FluxKontextMultiReferenceLatentMethod", "CFGGuider",
        // Fibo 2.0 с расширителем VGL (Ш8): JSON-описание сцены пишет Qwen3-VL 8B
        "TextGenerateV2",
        // SANA-Video 2.5 (SANA-2): узлы ComfyUI-SANA-Video-2.5 (Yebisu) читают веса только из
        // закреплённого каталога эталона, файлов хоста мимо assets не открывают
        "SANAVideo25ModelLoader", "SANAVideo25TextEncode", "SANAVideo25Sampler", "SANAVideo25VAEDecode",
    ];

    private static JsonObject Inputs(JsonObject wf, string node) => wf[node]!["inputs"]!.AsObject();

    private static string Class(JsonObject wf, string node) => wf[node]!["class_type"]!.GetValue<string>();

    [Fact]
    public void Генерация_СовпадаетСЭталономСтенда()
    {
        // Эталон — ~/ComfyUI/qwen-image21-int8-1gpu-api.json, правки — как в run_gen.py;
        // SageAttention между моделью и сэмплером (замер 2026-10-08: ×2 к bf16 без потери качества)
        var wf = ComfyWorkflows.GenerateImage("котик", "", 1328, 1328, 42, 25, 2, "ccs-local-media/job");

        wf.Select(p => p.Key).Should().BeEquivalentTo(["unet", "clip", "vae", "sage", "enc", "lat", "ks", "dec", "save"]);
        Inputs(wf, "unet")["unet_name"]!.GetValue<string>().Should().Be("qwen_image_2.1_int8_convrot.safetensors");
        Inputs(wf, "clip")["clip_name"]!.GetValue<string>().Should().Be("qwen3vl_8b_int8_convrot.safetensors");
        Class(wf, "sage").Should().Be("PathchSageAttentionKJ");
        Inputs(wf, "sage")["model"]!.ToJsonString().Should().Be("[\"unet\",0]");
        Inputs(wf, "sage")["sage_attention"]!.GetValue<string>().Should().Be("auto");
        Inputs(wf, "ks")["model"]!.ToJsonString().Should().Be("[\"sage\",0]");
        Inputs(wf, "clip")["type"]!.GetValue<string>().Should().Be("qwen_image");
        Inputs(wf, "vae")["vae_name"]!.GetValue<string>().Should().Be("qwen_image_2.1_vae_bf16.safetensors");
        Class(wf, "enc").Should().Be("TextEncodeQwenImage21");
        Inputs(wf, "enc")["prompt"]!.GetValue<string>().Should().Be("котик");
        Inputs(wf, "enc")["resolution"]!.GetValue<int>().Should().Be(1024);
        Inputs(wf, "lat")["batch_size"]!.GetValue<int>().Should().Be(2);
        var ks = Inputs(wf, "ks");
        ks["seed"]!.GetValue<long>().Should().Be(42);
        ks["steps"]!.GetValue<int>().Should().Be(25);
        ks["cfg"]!.GetValue<double>().Should().Be(1.0);
        ks["sampler_name"]!.GetValue<string>().Should().Be("euler");
        ks["scheduler"]!.GetValue<string>().Should().Be("simple");
        ks["negative"]!.ToJsonString().Should().Be("[\"enc\",1]");
        Inputs(wf, "save")["filename_prefix"]!.GetValue<string>().Should().Be("ccs-local-media/job");
    }

    [Fact]
    public void Turbo_Генерация_ДругойUnetИВосемьШагов()
    {
        var wf = ComfyWorkflows.GenerateImage("x", "", 1328, 1328, 1, ComfyWorkflows.StepsFor(LocalImageModels.Turbo), 1, "p",
            LocalImageModels.Turbo);

        Inputs(wf, "unet")["unet_name"]!.GetValue<string>().Should().Be("qwen_image_2.1_turbo_int8_convrot.safetensors");
        Inputs(wf, "ks")["steps"]!.GetValue<int>().Should().Be(8);
        Inputs(wf, "ks")["cfg"]!.GetValue<double>().Should().Be(1.0);
    }

    [Fact]
    public void Turbo_Правка_ДругойUnetИВосемьШагов_ЛораИзСтекаНеТеряется()
    {
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", lora: ("l.safetensors", 0.8), model: LocalImageModels.Turbo);

        Inputs(wf, "unet")["unet_name"]!.GetValue<string>().Should().Be("qwen_image_2.1_turbo_int8_convrot.safetensors");
        Inputs(wf, "ks")["steps"]!.GetValue<int>().Should().Be(8);
        Inputs(wf, "sage")["model"]!.ToJsonString().Should().Be("[\"lora\",0]");
    }

    [Fact]
    public void КачественнаяМодель_ИБезМодели_ПрежнийГраф()
    {
        var plain = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p");
        var quality = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", model: LocalImageModels.Quality);

        quality.ToJsonString().Should().Be(plain.ToJsonString());
        Inputs(plain, "unet")["unet_name"]!.GetValue<string>().Should().Be("qwen_image_2.1_int8_convrot.safetensors");
        Inputs(plain, "ks")["steps"]!.GetValue<int>().Should().Be(25);
    }

    [Fact]
    public void FaceDetail_НеЗависитОтTurbo()
    {
        var wf = ComfyWorkflows.FaceDetail("a.png", 1, "p");

        Inputs(wf, "unet")["unet_name"]!.GetValue<string>().Should().Be("qwen_image_2.1_int8_convrot.safetensors");
    }

    [Fact]
    public void Правка_БезРазмера_ХолстИзЭнкодера_РеференсыПоПорядку()
    {
        // Эталон — run_edit.py: resolution 0 и латент enc[2], если размер не задан
        var wf = ComfyWorkflows.EditImage("перекрась", ["ccs-local-media/a.png", "ccs-local-media/b.png"], null, 7, "p");

        var enc = Inputs(wf, "enc");
        enc["resolution"]!.GetValue<int>().Should().Be(0);
        enc["vae"]!.ToJsonString().Should().Be("[\"vae\",0]");
        enc["images.image_1"]!.ToJsonString().Should().Be("[\"img1\",0]");
        enc["images.image_2"]!.ToJsonString().Should().Be("[\"img2\",0]");
        Inputs(wf, "img1")["image"]!.GetValue<string>().Should().Be("ccs-local-media/a.png");
        Inputs(wf, "ks")["latent_image"]!.ToJsonString().Should().Be("[\"enc\",2]");
        wf.ContainsKey("lat").Should().BeFalse();
    }

    [Fact]
    public void Правка_СРазмером_СвойЛатентИResolution1024()
    {
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], (1664, 928), 7, "p");

        Inputs(wf, "enc")["resolution"]!.GetValue<int>().Should().Be(1024);
        Inputs(wf, "lat")["width"]!.GetValue<int>().Should().Be(1664);
        Inputs(wf, "ks")["latent_image"]!.ToJsonString().Should().Be("[\"lat\",0]");
    }

    [Fact]
    public void Правка_БольшеШестнадцатиРеференсов_Отказ()
    {
        var act = () => ComfyWorkflows.EditImage("x", Enumerable.Repeat("a.png", 17).ToList(), null, 1, "p");
        act.Should().Throw<ArgumentOutOfRangeException>();
    }

    [Fact]
    public void Правка_БезЛоры_ГрафБайтВБайтКакДоПравки()
    {
        // Необязательный параметр: без lora граф не отличается от собранного старой сигнатурой
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p");

        var expected = OldEditGraph("x", ["a.png"], null, 7, "p");
        wf.ToJsonString().Should().Be(expected.ToJsonString());
    }

    [Fact]
    public void Правка_СЛорой_УзелМеждуМодельюИСэйджем()
    {
        // Имя — из списка object_info стенда, иначе граф не прошёл бы схему нод
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p",
            ("minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors", 0.8));

        Class(wf, "lora").Should().Be("LoraLoaderModelOnly");
        Inputs(wf, "lora")["model"]!.ToJsonString().Should().Be("[\"unet\",0]");
        Inputs(wf, "lora")["lora_name"]!.GetValue<string>().Should()
            .Be("minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors");
        Inputs(wf, "lora")["strength_model"]!.GetValue<double>().Should().Be(0.8);
        Inputs(wf, "sage")["model"]!.ToJsonString().Should().Be("[\"lora\",0]");
        Inputs(wf, "ks")["model"]!.ToJsonString().Should().Be("[\"sage\",0]");
    }

    [Fact]
    public void Правка_СЭталоном_УзелСходстваСмотритНаТуЖеКартинку()
    {
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", faceReferences: ["r1.png", "r2.png"]);

        Class(wf, "sim").Should().Be("CcsFaceSimilarity");
        Inputs(wf, "sim")["references"]!.GetValue<string>().Should().Be("r1.png\nr2.png");
        Inputs(wf, "sim")["image"]!.ToJsonString().Should().Be(Inputs(wf, "save")["images"]!.ToJsonString());
    }

    [Fact]
    public void Правка_ПустойСписокЭталона_ГрафБезУзлаСходства()
    {
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", faceReferences: []);

        wf.ContainsKey("sim").Should().BeFalse();
        wf.ToJsonString().Should().Be(OldEditGraph("x", ["a.png"], null, 7, "p").ToJsonString());
    }

    [Fact]
    public void Правка_ЛораИЭталон_УзелСходстваТожеЕсть()
    {
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p",
            ("minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors", 0.8), ["r1.png"]);

        Class(wf, "lora").Should().Be("LoraLoaderModelOnly");
        Class(wf, "sim").Should().Be("CcsFaceSimilarity");
    }

    [Fact]
    public void Правка_СМаской_СклейкаВнеМаскиИСходник()
    {
        // Вне маски возвращаем исходный холст (img1): resize_source растягивает сгенерированное
        // до размера холста, поэтому результат графа ровно размера холста; sim меряет то, что сохраняется
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", faceReferences: ["r1.png"], mask: "m.png");

        // Цепочка маски: та же, что в инпейнте видео (общий помощник AddMaskSoftening)
        Class(wf, "mask").Should().Be("LoadImageMask");
        Inputs(wf, "mask")["channel"]!.GetValue<string>().Should().Be("red");
        Inputs(wf, "mask_grow")["mask"]!.ToJsonString().Should().Be("[\"mask\",0]");
        Inputs(wf, "mask_img")["mask"]!.ToJsonString().Should().Be("[\"mask_grow\",0]");
        Inputs(wf, "mask_blur")["image"]!.ToJsonString().Should().Be("[\"mask_img\",0]");
        Inputs(wf, "mask_soft")["image"]!.ToJsonString().Should().Be("[\"mask_blur\",0]");

        // Склейка: вне маски — исходный холст, внутри — сгенерированное
        Class(wf, "overlay").Should().Be("ImageCompositeMasked");
        Inputs(wf, "overlay")["destination"]!.ToJsonString().Should().Be("[\"img1\",0]", "фон — загруженный холст");
        Inputs(wf, "overlay")["source"]!.ToJsonString().Should().Be("[\"dec\",0]", "внутри маски — сгенерированное");
        Inputs(wf, "overlay")["resize_source"]!.GetValue<bool>().Should().BeTrue();
        Inputs(wf, "overlay")["mask"]!.ToJsonString().Should().Be("[\"mask_soft\",0]");
        Inputs(wf, "save")["images"]!.ToJsonString().Should().Be("[\"overlay\",0]", "сохраняется результат склейки");

        // Сходство лица: та же картинка, что сохраняется, плюс вход-маска
        Class(wf, "sim").Should().Be("CcsFaceSimilarity");
        Inputs(wf, "sim")["image"]!.ToJsonString().Should().Be(Inputs(wf, "save")["images"]!.ToJsonString());
        Inputs(wf, "sim")["mask"]!.ToJsonString().Should().Be("[\"mask\",0]");
    }

    [Fact]
    public void Правка_СМаскойБезЭталона_СклейкаБезУзлаСходства()
    {
        // Маска без эталона лица: склейка есть, узла сходства нет
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", mask: "m.png");

        Inputs(wf, "save")["images"]!.ToJsonString().Should().Be("[\"overlay\",0]");
        Inputs(wf, "overlay")["destination"]!.ToJsonString().Should().Be("[\"img1\",0]");
        Inputs(wf, "overlay")["source"]!.ToJsonString().Should().Be("[\"dec\",0]");
        Inputs(wf, "overlay")["resize_source"]!.GetValue<bool>().Should().BeTrue();
        wf.ContainsKey("sim").Should().BeFalse();
    }

    // Подстановка на лицо (ADR-028, решение 12): модель видит кроп вокруг цели, а не маску-образец;
    // результат приводится к размеру кропа и вклеивается в его место по вырезанной мягкой маске
    [Fact]
    public void Правка_СКропом_МодельВидитКроп_СклейкаВМестеКропа()
    {
        var crop = new LocalImageCrop(8, 16, 64, 32, 128, 64);
        var wf = ComfyWorkflows.EditImage("x", ["a.png", "b.png"], null, 7, "p",
            faceReferences: ["r1.png"], mask: "m.png", crop: crop);

        // Кроп режется из холста и увеличивается только вверх (размер считает C#, кратно 16)
        Class(wf, "crop").Should().Be("ImageCrop");
        Inputs(wf, "crop")["image"]!.ToJsonString().Should().Be("[\"img1\",0]");
        Inputs(wf, "crop")["x"]!.GetValue<int>().Should().Be(8);
        Inputs(wf, "crop")["y"]!.GetValue<int>().Should().Be(16);
        Inputs(wf, "crop")["width"]!.GetValue<int>().Should().Be(64);
        Inputs(wf, "crop")["height"]!.GetValue<int>().Should().Be(32);
        Class(wf, "crop_scale").Should().Be("ImageScale");
        Inputs(wf, "crop_scale")["image"]!.ToJsonString().Should().Be("[\"crop\",0]");
        Inputs(wf, "crop_scale")["upscale_method"]!.GetValue<string>().Should().Be("lanczos");
        Inputs(wf, "crop_scale")["width"]!.GetValue<int>().Should().Be(128);
        Inputs(wf, "crop_scale")["height"]!.GetValue<int>().Should().Be(64);
        Inputs(wf, "crop_scale")["crop"]!.GetValue<string>().Should().Be("disabled");

        // Энкодер: первая картинка — увеличенный кроп, остальные образцы не тронуты
        Inputs(wf, "enc")["images.image_1"]!.ToJsonString().Should().Be("[\"crop_scale\",0]", "модель видит кроп, а не холст");
        Inputs(wf, "enc")["images.image_2"]!.ToJsonString().Should().Be("[\"img2\",0]");

        // Выход модели приводится к размеру кропа, мягкая маска вырезается тем же прямоугольником
        Class(wf, "dec_fit").Should().Be("ImageScale");
        Inputs(wf, "dec_fit")["image"]!.ToJsonString().Should().Be("[\"dec\",0]");
        Inputs(wf, "dec_fit")["upscale_method"]!.GetValue<string>().Should().Be("lanczos");
        Inputs(wf, "dec_fit")["width"]!.GetValue<int>().Should().Be(64);
        Inputs(wf, "dec_fit")["height"]!.GetValue<int>().Should().Be(32);
        Inputs(wf, "dec_fit")["crop"]!.GetValue<string>().Should().Be("disabled");
        Class(wf, "mask_crop").Should().Be("CropMask");
        Inputs(wf, "mask_crop")["mask"]!.ToJsonString().Should().Be("[\"mask_soft\",0]");
        Inputs(wf, "mask_crop")["x"]!.GetValue<int>().Should().Be(8);
        Inputs(wf, "mask_crop")["y"]!.GetValue<int>().Should().Be(16);
        Inputs(wf, "mask_crop")["width"]!.GetValue<int>().Should().Be(64);
        Inputs(wf, "mask_crop")["height"]!.GetValue<int>().Should().Be(32);

        // Склейка в месте кропа: вне кропа холст не трогается вовсе (resize_source = false)
        Inputs(wf, "overlay")["destination"]!.ToJsonString().Should().Be("[\"img1\",0]", "фон — загруженный холст");
        Inputs(wf, "overlay")["source"]!.ToJsonString().Should().Be("[\"dec_fit\",0]", "внутри кропа — сгенерированное");
        Inputs(wf, "overlay")["x"]!.GetValue<int>().Should().Be(8);
        Inputs(wf, "overlay")["y"]!.GetValue<int>().Should().Be(16);
        Inputs(wf, "overlay")["resize_source"]!.GetValue<bool>().Should().BeFalse();
        Inputs(wf, "overlay")["mask"]!.ToJsonString().Should().Be("[\"mask_crop\",0]");
        Inputs(wf, "save")["images"]!.ToJsonString().Should().Be("[\"overlay\",0]", "сохраняется результат склейки");

        // Сходство — на всём холсте с полной маской: от кропа не зависит
        Class(wf, "sim").Should().Be("CcsFaceSimilarity");
        Inputs(wf, "sim")["image"]!.ToJsonString().Should().Be(Inputs(wf, "save")["images"]!.ToJsonString());
        Inputs(wf, "sim")["mask"]!.ToJsonString().Should().Be("[\"mask\",0]", "полная маска, а не вырезанная");
    }

    // Без кропа граф байт-в-байт прежний: явный null не отличим от опущнутого параметра
    [Fact]
    public void Правка_КропNull_ГрафБайтВБайтБезКропа()
    {
        var withNull = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", mask: "m.png", crop: null);
        var plain = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", mask: "m.png");

        withNull.ToJsonString().Should().Be(plain.ToJsonString());
    }

    // Вуаль (ADR-028, решение 12): модель видит копию холста с серой заливкой места правки,
    // а не чистый холст; склейка «вне маски — исходник» идёт по чистому холсту (img1)
    [Fact]
    public void Правка_СВуалью_МодельВидитКопию_СклейкаПоЧистомуХолсту()
    {
        var wf = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", mask: "m.png", modelCanvas: "veil.png");

        // Энкодер: первая картинка — вуаль-копия, а не чистый холст
        Inputs(wf, "enc")["images.image_1"]!.ToJsonString().Should().Be("[\"img1_veil\",0]", "модель видит вуаль-копию");
        Class(wf, "img1_veil").Should().Be("LoadImage");
        Inputs(wf, "img1_veil")["image"]!.GetValue<string>().Should().Be("veil.png");

        // Склейка: фон — ЧИСТЫЙ холст (img1), а не вуаль-копия; внутри — сгенерированное
        Inputs(wf, "overlay")["destination"]!.ToJsonString().Should().Be("[\"img1\",0]", "фон — чистый холст, а не вуаль");
        Inputs(wf, "overlay")["source"]!.ToJsonString().Should().Be("[\"dec\",0]");
    }

    // Вуаль null — граф байт-в-байт прежний (явный null не отличим от опущнутого параметра)
    [Fact]
    public void Правка_ВуальNull_ГрафБайтВБайтБезВуали()
    {
        var withNull = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", mask: "m.png", modelCanvas: null);
        var plain = ComfyWorkflows.EditImage("x", ["a.png"], null, 7, "p", mask: "m.png");

        withNull.ToJsonString().Should().Be(plain.ToJsonString());
    }

    // Сборка EditImage до правки: загрузчики Qwen-модели плюс те же ноды, что в текущей
    // (QwenLoaders/KSampler/AddDecodeAndSave приватные, поэтому загрузчики собраны руками)
    private static JsonObject OldEditGraph(string prompt, IReadOnlyList<string> images, (int Width, int Height)? size,
        long seed, string prefix)
    {
        var wf = new JsonObject
        {
            ["unet"] = Node("UNETLoaderMultiGPU", new JsonObject
            {
                ["unet_name"] = "qwen_image_2.1_int8_convrot.safetensors",
                ["weight_dtype"] = "default",
                ["device"] = "cuda:0",
            }),
            ["clip"] = Node("CLIPLoaderMultiGPU", new JsonObject
            {
                ["clip_name"] = "qwen3vl_8b_int8_convrot.safetensors",
                ["type"] = "qwen_image",
                ["device"] = "cuda:0",
            }),
            ["vae"] = Node("VAELoader", new JsonObject { ["vae_name"] = "qwen_image_2.1_vae_bf16.safetensors" }),
            ["sage"] = Node("PathchSageAttentionKJ", new JsonObject
            {
                ["model"] = Link("unet"),
                ["sage_attention"] = "auto",
                ["allow_compile"] = false,
            }),
        };
        var enc = new JsonObject
        {
            ["clip"] = Link("clip"),
            ["vae"] = Link("vae"),
            ["prompt"] = prompt,
            ["negative_prompt"] = "",
            ["resolution"] = size is null ? 0 : 1024,
        };
        for (var k = 1; k <= images.Count; k++)
        {
            wf[$"img{k}"] = Node("LoadImage", new JsonObject { ["image"] = images[k - 1] });
            enc[$"images.image_{k}"] = Link($"img{k}");
        }
        wf["enc"] = Node("TextEncodeQwenImage21", enc);

        JsonArray latent;
        if (size is { } s)
        {
            wf["lat"] = Node("EmptyLatentImage", new JsonObject
            {
                ["width"] = s.Width,
                ["height"] = s.Height,
                ["batch_size"] = 1,
            });
            latent = Link("lat");
        }
        else
        {
            latent = Link("enc", 2);
        }
        wf["ks"] = Node("KSampler", new JsonObject
        {
            ["model"] = Link("sage"),
            ["positive"] = Link("enc"),
            ["negative"] = Link("enc", 1),
            ["latent_image"] = latent,
            ["seed"] = seed,
            ["steps"] = ComfyWorkflows.DefaultSteps,
            ["cfg"] = 1.0,
            ["sampler_name"] = "euler",
            ["scheduler"] = "simple",
            ["denoise"] = 1.0,
        });
        wf["dec"] = Node("VAEDecode", new JsonObject { ["samples"] = Link("ks"), ["vae"] = Link("vae") });
        wf["save"] = Node("SaveImage", new JsonObject
        {
            ["images"] = Link("dec"),
            ["filename_prefix"] = prefix,
        });
        return wf;
    }

    private static JsonObject Node(string classType, JsonObject inputs) =>
        new() { ["class_type"] = classType, ["inputs"] = inputs };

    private static JsonArray Link(string node, int output = 0) => new(node, output);

    [Fact]
    public void ДоводкаЛиц_ПараметрыВыбранныеНаСтенде()
    {
        // Эталон — run_facedetail.py: denoise 0.65 и 16 шагов — выбор Андрея
        var wf = ComfyWorkflows.FaceDetail("ccs-local-media/in.png", 5, "p");

        var fd = Inputs(wf, "fd");
        fd["denoise"]!.GetValue<double>().Should().Be(0.65);
        fd["steps"]!.GetValue<int>().Should().Be(16);
        fd["guide_size"]!.GetValue<int>().Should().Be(768);
        fd["bbox_detector"]!.ToJsonString().Should().Be("[\"det\",0]");
        fd["model"]!.ToJsonString().Should().Be("[\"sage\",0]");
        Inputs(wf, "det")["model_name"]!.GetValue<string>().Should().Be("bbox/face_yolov8m.pt");
        Inputs(wf, "enc")["prompt"]!.GetValue<string>().Should().Be(ComfyWorkflows.FacePrompt);
        Inputs(wf, "save")["images"]!.ToJsonString().Should().Be("[\"fd\",0]");
    }

    [Fact]
    public void ДетекцияЛиц_ОдинУзел_ИмяФайлаВReferences()
    {
        var wf = ComfyWorkflows.FaceDetect("ccs-local-media/in.png");

        wf.Select(p => p.Key).Should().BeEquivalentTo(["detect"]);
        Class(wf, "detect").Should().Be("CcsFaceDetect");
        Inputs(wf, "detect")["references"]!.GetValue<string>().Should().Be("ccs-local-media/in.png");
    }

    [Theory]
    [InlineData(5, 124)]
    [InlineData(10, 243)]
    [InlineData(1, 39)]
    public void ДлинаКлипа_СеткаСемнадцатьКПлюсПять(int seconds, int frames)
    {
        ComfyWorkflows.FramesFor(seconds).Should().Be(frames);
        (ComfyWorkflows.FramesFor(seconds) % 17).Should().Be(5);
    }

    // Все шаблоны во всех ветках: и разрешённые ноды, и валидатор по object_info
    public static IEnumerable<object[]> AllGraphs() =>
        new (string Name, JsonObject Graph)[]
        {
            ("generate", ComfyWorkflows.GenerateImage("a", "", 1328, 1328, 1, 25, 1, "p")),
            ("edit", ComfyWorkflows.EditImage("a", ["x.png", "y.png"], null, 1, "p")),
            ("edit-size", ComfyWorkflows.EditImage("a", ["x.png"], (1664, 928), 1, "p")),
            // Без эталона лица: склейка вне маски, но без узла сходства (он не в object_info)
            ("edit-mask", ComfyWorkflows.EditImage("a", ["x.png"], null, 1, "p", mask: "m.png")),
            // Подстановка на лицо (ADR-028, решение 12): кроп вокруг цели, склейка в месте кропа
            ("edit-crop", ComfyWorkflows.EditImage("a", ["x.png"], null, 1, "p", mask: "m.png",
                crop: new LocalImageCrop(8, 16, 64, 32, 128, 64))),
            ("klein-generate", ComfyWorkflows.KleinGenerate("ёжик", 1664, 928, 1, 2, "p")),
            ("h3image-generate", ComfyWorkflows.H3ImageGenerate("ёжик", 2752, 1536, 1, 1, "p")),
            ("fibo2-generate", ComfyWorkflows.Fibo2Generate("ёжик", 1424, 800, 1, 2, "p")),
            ("krea2-generate", ComfyWorkflows.Krea2Generate("ёжик", 1424, 800, 1, 2, "p")),
            ("moss-generate", ComfyWorkflows.MossGenerate("ёжик", 832, 1248, 1, 1, "p")),
            ("krea2-style", ComfyWorkflows.Krea2StyleGenerate("ёжик", Krea2Styles.Find("darkbrush"), 1424, 800, 1, 2, "p")),
            ("krea2-style-reference", ComfyWorkflows.Krea2StyleReference("ёжик", "x.png", 1024, 1024, 1, 1, "p")),
            ("fibo2-render", ComfyWorkflows.Fibo2Render("{\"short_description\":\"ёжик\"}", 1424, 800, 1, "p")),
            ("fibo2-refine", ComfyWorkflows.Fibo2Refine("{\"short_description\":\"ёжик\"}", "background and setting", "зимний лес",
                1424, 800, 1, "p")),
            ("fibo2-generate-turbo", ComfyWorkflows.Fibo2Generate("ёжик", 1024, 1024, 1, 1, "p", turbo: true)),
            ("fibo2-edit", ComfyWorkflows.Fibo2Edit("добавь лодку", ["x.png"], null, 1, "p", turbo: true)),
            ("fibo2-multi", ComfyWorkflows.Fibo2Edit("сложи", ["a.png", "b.png", "c.png", "d.png"], (1024, 1024), 1, "p", turbo: false)),
            ("h3image-generate-batch", ComfyWorkflows.H3ImageGenerate("ёжик", 2048, 2048, 1, 3, "p")),
            ("h3image-edit", ComfyWorkflows.H3ImageEdit("добавь лодку", ["x.png"], (2048, 2048), 1, "p")),
            ("h3image-multi", ComfyWorkflows.H3ImageEdit("сложи", Enumerable.Range(1, 16).Select(i => $"r{i}.png").ToList(),
                (2048, 2048), 1, "p")),
            ("h3image-character", ComfyWorkflows.H3ImageEdit("сюда его", ["x.png", "f1.png", "f2.png"], (2048, 2048), 1, "p",
                ["f1.png", "f2.png"])),
            ("klein-edit", ComfyWorkflows.KleinEdit("добавь лодку", ["x.png"], (1328, 1328), 1, "p")),
            ("klein-multi", ComfyWorkflows.KleinEdit("сложи", Enumerable.Range(1, 10).Select(i => $"r{i}.png").ToList(),
                (1104, 1472), 1, "p")),
            // Персонаж на Klein: холст полным, образцы апсемплеру ужатыми (узел сходства — не в object_info)
            ("klein-character", ComfyWorkflows.KleinEdit("сюда его", ["x.png", "f1.png", "f2.png"], (1328, 1328), 1, "p",
                upsamplerMegapixels: ComfyWorkflows.KleinUpsamplerMegapixels, upsamplerKeep: 1)),
            ("face", ComfyWorkflows.FaceDetail("x.png", 1, "p")),
            ("face-detect", ComfyWorkflows.FaceDetect("x.png")),
            ("t2v", ComfyWorkflows.TextToVideo("a", 1344, 768, 124, 1, false, "p", "l")),
            ("t2v-fast", ComfyWorkflows.TextToVideo("a", 768, 1344, 243, 1, true, "p", "l")),
            ("i2v", ComfyWorkflows.ImageToVideo("x.png", null, "a", 1344, 768, 124, 1, false, "p", "l")),
            ("i2v-last-fast", ComfyWorkflows.ImageToVideo("x.png", "y.png", "a", 864, 480, 124, 1, true, "p", "l")),
            ("upscale-single", ComfyWorkflows.UpscaleVideo("v.latent", "a.latent", "x.png", "a", 2528, 1440, 124, 1, false, "p")),
            ("upscale-tiled-t2v", ComfyWorkflows.UpscaleVideo("v.latent", "a.latent", null, "a", 1536, 2688, 243, 1, true, "p")),
            ("inpaint", ComfyWorkflows.InpaintVideo("v.mp4", "m.png", "a", 864, 480, 124, 1, "p")),
            ("r2v-images", ComfyWorkflows.ReferenceToVideo("a", ["x.png"], [], [], 1344, 768, 124, false, 1, "p")),
            ("r2v-all", ComfyWorkflows.ReferenceToVideo("a", Enumerable.Range(0, 9).Select(i => $"r{i}.png").ToList(),
                ["v1.mp4", "v2.mp4", "v3.mp4"], ["a1.wav", "a2.wav", "a3.wav"], 768, 1344, 243, true, 1, "p")),
            ("music-ace", ComfyWorkflows.AceMusic("rock", "[Verse]\nла", 180, "ru", 96, "A minor", 1, "p")),
            ("music-ace-instrumental", ComfyWorkflows.AceMusic("ambient", "", 30, "unknown", 70, "C major", 1, "p")),
            ("music-yue2", ComfyWorkflows.YuE2Music("pop", "[Verse]\nла", null, 120, 1, "p")),
            ("music-yue2-abc", ComfyWorkflows.YuE2Music("pop", "[Verse]\nла", "X:1\nK:C\nCDEF|", 120, 1, "p")),
            ("music-minimax", ComfyWorkflows.MiniMaxMusic("lofi", "[Verse]\nла", 120, 1, "p")),
            ("music-yue2-cover", ComfyWorkflows.YuE2Cover("folk", "[Verse]\nла", "ccs-local-media/lm_1-src.mp3", 60, 1, "p")),
            ("audio-worker", ComfyWorkflows.AudioWorker("separate", new JsonObject { ["mode"] = "vocals" },
                ["ccs-local-media/lm_1-src.wav"], "lm_1", 30)),
            // Ручные модели (задача ececa8be): pi-H3 1.5 на узлах piFlow, Ideogram NF4 и BEN3 — операциями воркера
            ("pi-h3", ComfyWorkflows.PiH3Video("a.png", "b.png", "a", 1, "p")),
            // SANA-Video 2.5 (SANA-2): съёмка только по тексту, граф — эталон стенда Video
            ("sana25", ComfyWorkflows.Sana25Video("a", 1, "p")),
            ("worker-ideogram", ComfyWorkflows.AudioWorker(ComfyWorkflows.WorkerIdeogram,
                new JsonObject { ["prompt"] = "a", ["seed"] = 1 }, ["ccs-local-media/lm_1-in1.png"], "ie_1", 10)),
            ("worker-ben3", ComfyWorkflows.AudioWorker(ComfyWorkflows.WorkerBen3, new JsonObject(),
                ["ccs-local-media/lm_1-in1.png"], "ie_1", 5)),
        }.Select(g => new object[] { g.Name, g.Graph });

    [Theory]
    [MemberData(nameof(AllGraphs))]
    public void ВсеШаблоны_ТолькоРазрешённыеНоды(string name, JsonObject wf)
    {
        wf.Select(p => Class(wf, p.Key)).Should().OnlyContain(c => AllowedClasses.Contains(c), name);
    }

    // Замена validate_prompt ComfyUI без живой очереди: входы, типы связей, значения списков и
    // диапазоны — по снимку object_info стенда (офлайн, CPU; сам снимок — dump_object_info.py)
    [Theory]
    [MemberData(nameof(AllGraphs))]
    public void ВсеШаблоны_ПроходятСхемуНодСтенда(string name, JsonObject wf)
    {
        ComfyGraphValidator.Validate(wf, ComfyReferenceFiles.ObjectInfo()).Should().BeEmpty(name);
    }

    // Белый список операций живёт в двух местах: WorkerOps бэкенда и OPS узла CcsAudioWorker
    // (deploy/comfyui/audio). Разошлись — операция бэкенда упадёт в ComfyUI «Value not in list»
    [Fact]
    public void АудиоВоркер_ОперацииБэкендаСовпадаютСУзлом()
    {
        var node = ComfyReferenceFiles.ObjectInfo()["CcsAudioWorker"]!["input"]!["required"]!["op"]![0]!.AsArray()
            .Select(v => v!.GetValue<string>());

        node.Should().BeEquivalentTo(ComfyWorkflows.WorkerOps);
    }

    [Fact]
    public void Валидатор_ЛовитОшибкуСхемы()
    {
        // Сам сторож обязан краснеть: чужой вход, неверный тип связи, значение вне списка, пропуск
        var wf = ComfyWorkflows.TextToVideo("a", 1344, 768, 124, 1, false, "p", "l");
        wf["save"]!["inputs"]!["crf"] = 23;
        wf["t2v"]!["inputs"]!["vae"] = new JsonArray("gpuset", 0);
        wf["sampler_ksel"]!["inputs"]!["sampler_name"] = "нет-такого";
        wf["t2v"]!["inputs"]!.AsObject().Remove("length");

        var errors = ComfyGraphValidator.Validate(wf, ComfyReferenceFiles.ObjectInfo());

        errors.Should().Contain(e => e.Contains("save") && e.Contains("crf"));
        errors.Should().Contain(e => e.Contains("t2v") && e.Contains("vae"));
        errors.Should().Contain(e => e.Contains("sampler_ksel") && e.Contains("sampler_name"));
        errors.Should().Contain(e => e.Contains("t2v") && e.Contains("length"));
    }

    [Fact]
    public void Промпт_ОстаётсяСтрокойГрафа_АНеСтруктурой()
    {
        // Текст, похожий на JSON графа, не должен превращаться в ноды
        const string hostile = "\"}, \"evil\": {\"class_type\": \"LoadImageFromPath\"";
        var wf = ComfyWorkflows.GenerateImage(hostile, "", 1328, 1328, 1, 25, 1, "p");

        var reparsed = JsonNode.Parse(wf.ToJsonString())!.AsObject();
        reparsed.ContainsKey("evil").Should().BeFalse();
        Inputs(reparsed, "enc")["prompt"]!.GetValue<string>().Should().Be(hostile);
    }

    // ─── MiniMax H3: снимки против эталонов стенда ───────────────────────────
    // Копии ~/ComfyUI-h3-tools/workflows/* (прошли validate_prompt ComfyUI) лежат в
    // ComfyReference/. Шаблон строится с теми же значениями, что в эталоне, и обязан совпасть
    // с ним целиком — нода в ноду, вход во вход

    private const long RefSeed = 20260925;
    private const string RefImage = "portrait_1344x768.png";

    [Theory]
    [InlineData("i2v_A_1344x768_124", false)]
    [InlineData("i2v_AS_1344x768_124", true)]
    public void КартинкаВВидео_СовпадаетСЭталономСтенда(string name, bool fast)
    {
        var reference = ComfyReferenceFiles.Graph(name);

        var wf = ComfyWorkflows.ImageToVideo(RefImage, null, RefPrompt(reference, "i2v"), 1344, 768, 124, RefSeed, fast,
            $"h3bench/{name}", $"h3bench/latents/{name}");

        ComfyGraphDiff.Compare(wf, reference).Should().BeEmpty();
    }

    [Fact]
    public void ТекстВВидео_СовпадаетСЭталономСтенда()
    {
        var reference = ComfyReferenceFiles.Graph("t2v_A_1344x768_124");
        // SaveConditioning в эталоне — для замеров стенда; апскейл пересобирает conditioning сам
        reference.Remove("cond_save");

        var wf = ComfyWorkflows.TextToVideo(RefPrompt(reference, "t2v"), 1344, 768, 124, RefSeed, false,
            "h3bench/t2v_A_1344x768_124", "h3bench/latents/t2v_A_1344x768_124");

        ComfyGraphDiff.Compare(wf, reference).Should().BeEmpty();
    }

    [Theory]
    [InlineData("uplat_1440_single", 2528, 1440, false)]
    [InlineData("uplat_1440_tiled", 2528, 1440, true)]
    [InlineData("uplat_2k_tiled", 2688, 1536, true)]
    public void Апскейл_СовпадаетСЭталономСтенда(string name, int width, int height, bool tiled)
    {
        var reference = ComfyReferenceFiles.Graph(name);

        var wf = ComfyWorkflows.UpscaleVideo("h3_upscale_src_video.latent", "h3_upscale_src_audio.latent", RefImage,
            RefPrompt(reference, "i2v_hi"), width, height, 124, RefSeed, tiled, $"h3bench/{name}");

        ComfyGraphDiff.Compare(wf, reference).Should().BeEmpty();
    }

    [Fact]
    public void Инпейнт_СовпадаетСЭталономСтенда()
    {
        var reference = ComfyReferenceFiles.Graph("inpaint_864x480_124");

        var wf = ComfyWorkflows.InpaintVideo("h3_inpaint_src_864x480.mp4", "h3_inpaint_mask_864x480.png",
            RefPrompt(reference, "r2v"), 864, 480, 124, RefSeed, "h3bench/inpaint_864x480_124");

        // Эталон стенда — без наложения исходника (его добавили по замеру d653be60): других
        // расхождений, кроме наложения, быть не должно
        ComfyGraphDiff.Compare(wf, reference).Should().BeEquivalentTo(
        [
            "adec: нет ноды",
            "mask_grow: лишняя нода", "mask_img: лишняя нода", "mask_blur: лишняя нода", "mask_soft: лишняя нода",
            "src_frames: лишняя нода", "overlay: лишняя нода",
            "video.images: [\"overlay\",0] ≠ [\"vdec\",0]",
            "video.fps: [\"src_parts\",2] ≠ 24",
            "video.audio: [\"src_parts\",1] ≠ [\"adec\",0]",
        ]);
    }

    [Fact]
    public void Инпейнт_ВнеМаски_ИсходникИИсходныйЗвук()
    {
        var wf = ComfyWorkflows.InpaintVideo("v.mp4", "m.png", "a", 864, 480, 124, 1, "p");

        Inputs(wf, "overlay")["destination"]!.ToJsonString().Should().Be("[\"src_frames\",0]", "фон — исходные кадры");
        Inputs(wf, "overlay")["source"]!.ToJsonString().Should().Be("[\"vdec\",0]", "внутри маски — сгенерированное");
        Inputs(wf, "overlay")["mask"]!.ToJsonString().Should().Be("[\"mask_soft\",0]");
        Inputs(wf, "mask_grow")["mask"]!.ToJsonString().Should().Be("[\"mask\",0]");
        Inputs(wf, "src_frames")["length"]!.GetValue<int>().Should().Be(124, "исходник не длиннее генерации");
        Inputs(wf, "video")["images"]!.ToJsonString().Should().Be("[\"overlay\",0]");
        Inputs(wf, "video")["audio"]!.ToJsonString().Should().Be("[\"src_parts\",1]", "звук исходника, а не сгенерированный");
        wf.ContainsKey("adec").Should().BeFalse();
    }

    [Fact]
    public void Сверка_ЛовитРасхождениеСЭталоном()
    {
        var reference = ComfyReferenceFiles.Graph("i2v_A_1344x768_124");
        var wf = ComfyWorkflows.ImageToVideo(RefImage, null, RefPrompt(reference, "i2v"), 1344, 768, 124, RefSeed, true,
            "h3bench/i2v_A_1344x768_124", "h3bench/latents/i2v_A_1344x768_124");

        ComfyGraphDiff.Compare(wf, reference).Should().Contain(d => d.Contains("sparse"));
    }

    [Fact]
    public void КартинкаВВидео_ПоследнийКадр_ОтдельнаяЗагрузка()
    {
        var wf = ComfyWorkflows.ImageToVideo("a.png", "b.png", "x", 1344, 768, 124, 1, false, "p", "l");

        Inputs(wf, "i2v")["first_frame"]!.ToJsonString().Should().Be("[\"img\",0]");
        Inputs(wf, "i2v")["last_frame"]!.ToJsonString().Should().Be("[\"img_last\",0]");
        Inputs(wf, "img_last")["image"]!.GetValue<string>().Should().Be("b.png");
    }

    [Fact]
    public void Видео_ЛатентыВидеоИАудио_ПодПрефиксомЗадачи()
    {
        var wf = ComfyWorkflows.TextToVideo("x", 1344, 768, 124, 1, false, "p", "ccs-local-media/latents/lm_1");

        Inputs(wf, "lat_save_v")["filename_prefix"]!.GetValue<string>().Should().Be("ccs-local-media/latents/lm_1_video");
        Inputs(wf, "lat_save_a")["filename_prefix"]!.GetValue<string>().Should().Be("ccs-local-media/latents/lm_1_audio");
        Inputs(wf, "lat_save_a")["samples"]!.ToJsonString().Should().Be("[\"lat_split\",1]");
    }

    [Fact]
    public void Апскейл_ВидеоПоТексту_БезПервогоКадра()
    {
        var wf = ComfyWorkflows.UpscaleVideo("v.latent", "a.latent", null, "x", 2528, 1440, 124, 1, false, "p");

        wf.ContainsKey("img").Should().BeFalse();
        Inputs(wf, "i2v_hi").ContainsKey("first_frame").Should().BeFalse();
    }

    [Fact]
    public void Референсы_НумерацияAutogrowСНуля_ЗвукВидеоВПарныйВход()
    {
        var wf = ComfyWorkflows.ReferenceToVideo("x", ["a.png", "b.png"], ["v.mp4"], ["s.wav"], 1344, 768, 124, true, 1, "p");

        var r2v = Inputs(wf, "r2v");
        r2v["ref_images.ref_image_0"]!.ToJsonString().Should().Be("[\"ref_img0\",0]");
        r2v["ref_images.ref_image_1"]!.ToJsonString().Should().Be("[\"ref_img1\",0]");
        r2v["ref_videos.ref_video_0"]!.ToJsonString().Should().Be("[\"ref_vid0_parts\",0]");
        r2v["ref_video_audios.ref_video_audio_0"]!.ToJsonString().Should().Be("[\"ref_vid0_parts\",1]");
        r2v["ref_audios.ref_audio_0"]!.ToJsonString().Should().Be("[\"ref_aud0\",0]");
        r2v["ref_image_size"]!.GetValue<string>().Should().Be("max");
        Inputs(wf, "sampler_sched")["steps"]!.GetValue<int>().Should().Be(4);
        Inputs(wf, "lora")["lora_name"]!.GetValue<string>().Should().Be("minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors");
    }

    [Fact]
    public void Референсы_ДесятьКартинок_Отказ()
    {
        var act = () => ComfyWorkflows.ReferenceToVideo("x", Enumerable.Repeat("a.png", 10).ToList(), [], [],
            1344, 768, 124, false, 1, "p");
        act.Should().Throw<ArgumentOutOfRangeException>();
    }

    // ─── SANA-Video 2.5 (SANA-2): шаблон против эталона исполненного графа ─────
    // Копия /home/an/sana25-etalon/sana25_1344x768.json — граф, который SANA-1 реально исполнил
    // на стенде Video (seed 42). Шаблон строится с теми же значениями и обязан совпасть
    // с эталоном нода в ноду, вход во вход

    private const string Sana25RefPrefix = "video/sana25-42";

    [Fact]
    public void SanaGraph_СовпадаетСЭталономИсполненногоГрафа_Seed42()
    {
        var reference = ComfyReferenceFiles.Graph("sana25_1344x768");
        var prompt = Inputs(reference, "2")["prompt"]!.GetValue<string>();

        var wf = ComfyWorkflows.Sana25Video(prompt, 42, Sana25RefPrefix);

        ComfyGraphDiff.Compare(wf, reference).Should().BeEmpty();
    }

    [Fact]
    public void SanaGraph_ИменаИзВедомостиКонстантыИПрофильПроверенногоГрафа()
    {
        var wf = ComfyWorkflows.Sana25Video("кот потягивается", 42, "ccs-local-media/lv_x");

        // Имена весов — константы ведомости SANA-1 (manifest.json), не репозитории HF
        Inputs(wf, "1")["model_name"]!.GetValue<string>()
            .Should().Be(ComfyWorkflows.Sana25Model).And.Be("sana_video_2.5_fewstep_yebisu_w6a8.safetensors");
        Inputs(wf, "2")["text_encoder_name"]!.GetValue<string>()
            .Should().Be(ComfyWorkflows.Sana25TextEncoder).And.Be("qwen3_vl_4b_sana25_yebisu_int8.safetensors");
        // VAE-пути закреплены каталогом эталона: входы nodes.py from_pretrained иначе принимают репо
        Inputs(wf, "3")["audio_vae_source"]!.GetValue<string>().Should().Be(ComfyWorkflows.Sana25AssetsDir);
        Inputs(wf, "4")["video_vae_source"]!.GetValue<string>().Should().Be(ComfyWorkflows.Sana25AssetsDir);
        ComfyWorkflows.Sana25AssetsDir.Should().Be("/home/an/sana25-254b252d/assets");

        // Проверенный профиль: 1344×768, 5 с, 24 кадра/с, 4 шага, MP4/H264
        var (width, height) = ComfyWorkflows.Sana25Size;
        Inputs(wf, "3")["width"]!.GetValue<int>().Should().Be(width).And.Be(1344);
        Inputs(wf, "3")["height"]!.GetValue<int>().Should().Be(height).And.Be(768);
        Inputs(wf, "3")["duration"]!.GetValue<int>().Should().Be(ComfyWorkflows.Sana25Seconds).And.Be(5);
        Inputs(wf, "3")["fps"]!.GetValue<int>().Should().Be(24);
        Inputs(wf, "3")["steps"]!.GetValue<int>().Should().Be(ComfyWorkflows.Sana25Steps).And.Be(4);
        Inputs(wf, "5")["fps"]!.GetValue<int>().Should().Be(24, "CreateVideo получает тот же VideoFps, что и сэмплер");
        Inputs(wf, "5")["audio"]!.ToJsonString().Should().Be("[\"3\",1]", "звук — выход AUDIO сэмплера");
        Inputs(wf, "6")["format"]!.GetValue<string>().Should().Be("mp4");
        Inputs(wf, "6")["format.codec"]!.GetValue<string>().Should().Be("h264");
        // Кадры в граф не передаются: узел считает их сам по duration × fps (120, не сетка 17k+5 у H3)
        wf.Should().NotContainKey("img").And.NotContainKey("img_last");
        Inputs(wf, "3").ContainsKey("length").Should().BeFalse();
        ComfyWorkflows.Sana25Frames.Should().Be(ComfyWorkflows.Sana25Seconds * ComfyWorkflows.VideoFps);
    }

    [Fact]
    public void SanaGraph_НетСсылокВидаOrgRepo_ТокенизаторНеОткатываетсяНаHF()
    {
        // R-SANA-1 (риск 2): если qwen25_tokenizer нет рядом, узел откатывается на Qwen/Qwen3-VL-4B-Instruct
        // с HF; audio_vae_source/video_vae_source принимают любой путь или репо. В шаблоне таких
        // значений быть не должно: любой слэш — только в абсолютном закреплённом пути
        var wf = ComfyWorkflows.Sana25Video("любой текст", 42, "ccs-local-media/lv_x");

        foreach (var (id, node) in wf)
            foreach (var (key, value) in node!["inputs"]!.AsObject())
                if (key != "filename_prefix" && value is JsonValue v && v.TryGetValue<string>(out var s) && s.Contains('/'))
                    s.Should().StartWith("/", $"{id}.{key}: в шаблоне — только абсолютные закреплённые пути, репозиториев вида org/repo нет");

        wf.ToJsonString().Should().NotContain("Qwen/Qwen3-VL").And.NotContain("MiniMaxAI/MiniMax-H3")
            .And.NotContain("Efficient-Large-Model/LTX-2.3-Diffusers");
    }

    [Fact]
    public void SanaGraph_ПроизвольныйТекстНеМеняетИменаИструктуру()
    {
        var reference = ComfyReferenceFiles.Graph("sana25_1344x768");
        const string hostile = "«кот» {\"evil\": \"LoadImageFromPath\"}, ../../etc/passwd,MiniMaxAI/MiniMax-H3";
        var wf = ComfyWorkflows.Sana25Video(hostile, 42, Sana25RefPrefix);

        // Структура и имена — как в эталоне: после подстановки промпта расхождений нет
        var normalized = JsonNode.Parse(wf.ToJsonString())!.AsObject();
        normalized["2"]!["inputs"]!.AsObject()["prompt"] = reference["2"]!["inputs"]!["prompt"]!.DeepClone();
        ComfyGraphDiff.Compare(normalized, reference).Should().BeEmpty();
        // Текст остаётся значением промпта и не превращается в ноды графа
        Inputs(wf, "2")["prompt"]!.GetValue<string>().Should().Be(hostile);
        wf.Count.Should().Be(6);
        foreach (var id in new[] { "1", "2", "3", "4", "5", "6" })
            wf.ContainsKey(id).Should().BeTrue($"нода {id} на своём месте");
    }

    private static string RefPrompt(JsonObject reference, string node) => Inputs(reference, node)["prompt"]!.GetValue<string>();
}
