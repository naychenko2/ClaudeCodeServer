using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Контракт протокола медиа-шлюза v1/v2 (К1, ADR-044): DTO несут ни графа, ни пути, ни
/// prompt_id — наружу едет только байтовый шов. Сторож инварианта на уровне сериализации
/// и имён свойств; белые списки операций и ключей args звука — здесь же. Поведенческая
/// валидация полей — за контроллером шлюза (К3, М3/М5).
/// </summary>
public class MediaGatewayProtocolTests
{
    // Подстрок-контрабанда в JSON: wire-формат протокола не передаёт ни графа, ни пути, ни prompt_id
    private static readonly string[] ForbiddenInJson = ["graph", "path", "prompt_id"];

    // В именах свойств критерий К1 говорит PromptId (без подчёркивания) — проверяем и тот, и другой вид
    private static readonly string[] ForbiddenInNames = ["graph", "path", "promptid", "prompt_id"];

    // Биометрия и внешние ссылки вне v2 (ADR-044 §9): клон голоса (reference, voiceModel,
    // voiceIndex), образец мастеринга (reference), обучение голоса по кускам (clips).
    // Только для аудио-DTO: FaceReferences заявки картинок законен в v1, а поле voice у
    // speech — готовый диктор, а не образец голоса, поэтому его в запрете нет
    private static readonly string[] ForbiddenInAudioNames =
        ["graph", "path", "promptid", "prompt_id", "reference", "clips", "voicemodel", "voiceindex"];

    // Wire-формат шлюза — camelCase (так сериализует ASP.NET Core); круговой проход — тем же набором
    private static readonly JsonSerializerOptions WireJson = new(JsonSerializerDefaults.Web);

    private static readonly MediaGatewayVideoSubmitRequest SampleVideo = new(
        Prompt: "девушка идёт по набережной",
        FirstFrame: [9, 8, 7],
        LastFrame: [6, 5, 4],
        Seconds: 5,
        Size: "full",
        Model: LocalVideoModels.MiniMaxH3,
        Seed: 7,
        Sound: true);

    private static readonly MediaGatewayAudioSubmitRequest SampleAudio = new(
        Op: MediaGatewayAudioOps.Speech,
        Args: new JsonObject { ["text"] = "привет", ["engine"] = "qwen", ["language"] = "ru" },
        Audio: [1, 2, 3]);

    private static readonly MediaGatewayJobSubmitRequest SampleSubmit = new(
        Op: MediaGatewayProtocol.OpEdit,
        Prompt: "замени фон на закат",
        Images: [[1, 2, 3], [4, 5, 6]],
        Aspect: "16:9",
        Count: 2,
        Seed: 42,
        EraseMask: [7, 8, 9],
        Model: LocalImageModels.Quality,
        Kind: MediaGatewayProtocol.KindImageEditor);

    private static readonly MediaGatewayJobStatusResponse SampleStatus = new(
        Id: "job-1",
        State: MediaGatewayProtocol.StateQueued,
        QueuePosition: 1,
        EtaSeconds: 30);

    [Fact]
    public void СериализацияЗаявкиНеНесётГрафаПутиPromptId()
    {
        var json = JsonSerializer.Serialize(SampleSubmit);

        foreach (var forbidden in ForbiddenInJson)
            json.Contains(forbidden, StringComparison.OrdinalIgnoreCase)
                .Should().BeFalse(because: $"протокол v1 не передаёт «{forbidden}» наружу (ADR-044 §3)");
    }

    [Fact]
    public void СериализацияОпросаНеНесётГрафаПутиPromptId()
    {
        var json = JsonSerializer.Serialize(SampleStatus);

        foreach (var forbidden in ForbiddenInJson)
            json.Contains(forbidden, StringComparison.OrdinalIgnoreCase)
                .Should().BeFalse(because: $"протокол v1 не передаёт «{forbidden}» наружу (ADR-044 §3)");
    }

    [Fact]
    public void ИменаСвойствНеНесутГрафаПутиPromptId()
    {
        foreach (var type in new[] { typeof(MediaGatewayJobSubmitRequest), typeof(MediaGatewayJobStatusResponse) })
        {
            var names = type.GetProperties().Select(p => p.Name);
            foreach (var name in names)
                foreach (var forbidden in ForbiddenInNames)
                    name.Contains(forbidden, StringComparison.OrdinalIgnoreCase)
                        .Should().BeFalse(because: $"свойство «{name}» типа {type.Name} — контрабанда в контракте v1");
        }
    }

    [Fact]
    public void ВерсияПротоколаV2ИПотолокТела()
    {
        // v2 добавила заявки видео и звука (ADR-044 §9); заявка картинок v1 не менялась
        MediaGatewayProtocol.Version.Should().Be("2");
        // 32–64 МиБ: под редактор с образцами (холст + до 16 картинок, base64 +треть)
        MediaGatewayProtocol.MaxRequestBytes.Should().BeInRange(32 * 1024 * 1024, 64 * 1024 * 1024);
    }

    // ── v2: видео и звук (ADR-044 §9) ────────────────────────────────────────

    [Fact]
    public void СериализацияВидеоЗаявки_ВCamelCase()
    {
        var json = JsonSerializer.Serialize(SampleVideo, WireJson);

        foreach (var name in new[]
                 {
                     "\"prompt\"", "\"firstFrame\"", "\"lastFrame\"", "\"seconds\"", "\"size\"",
                     "\"model\"", "\"seed\"", "\"sound\"",
                 })
            json.Should().Contain(name, because: "wire-формат шлюза — camelCase");
    }

    [Fact]
    public void ВидеоЗаявка_КруговойПроход()
    {
        var json = JsonSerializer.Serialize(SampleVideo, WireJson);
        var back = JsonSerializer.Deserialize<MediaGatewayVideoSubmitRequest>(json, WireJson)!;

        back.Prompt.Should().Be(SampleVideo.Prompt);
        back.FirstFrame.Should().Equal(SampleVideo.FirstFrame);
        back.LastFrame.Should().Equal(SampleVideo.LastFrame);
        back.Seconds.Should().Be(5);
        back.Size.Should().Be("full");
        back.Model.Should().Be(LocalVideoModels.MiniMaxH3);
        back.Seed.Should().Be(7);
        back.Sound.Should().BeTrue();
    }

    [Fact]
    public void СериализацияАудиоЗаявки_ВCamelCaseИКруговойПроход()
    {
        var json = JsonSerializer.Serialize(SampleAudio, WireJson);

        foreach (var name in new[] { "\"op\"", "\"args\"", "\"audio\"" })
            json.Should().Contain(name, because: "wire-формат шлюза — camelCase");

        var back = JsonSerializer.Deserialize<MediaGatewayAudioSubmitRequest>(json, WireJson)!;
        back.Op.Should().Be(MediaGatewayAudioOps.Speech);
        back.Prompt.Should().BeNull();
        back.Args!["text"]!.GetValue<string>().Should().Be("привет");
        back.Args["engine"]!.GetValue<string>().Should().Be("qwen");
        back.Audio.Should().Equal(SampleAudio.Audio);
        back.Video.Should().BeNull();
    }

    [Fact]
    public void БелыйСписокОперацийЗвука()
    {
        MediaGatewayAudioOps.All.Should().BeEquivalentTo(new[]
        {
            "speech", "music-generate", "music-edit", "separate", "transcribe", "enhance", "to-midi", "sfx", "video-to-audio",
        });

        foreach (var op in MediaGatewayAudioOps.All)
        {
            MediaGatewayAudioOps.TryParse(op, out var parsed).Should().BeTrue(because: $"операция «{op}» в белом списке");
            parsed.Should().Be(op);
        }

        // Пробелы по краям не делают операцию чужой; незнакомое значение — отказ, а не умолчание
        MediaGatewayAudioOps.TryParse(" speech ", out var trimmed).Should().BeTrue();
        trimmed.Should().Be("speech");
        MediaGatewayAudioOps.TryParse("clone", out _).Should().BeFalse();
        MediaGatewayAudioOps.TryParse("voice-convert", out _).Should().BeFalse();
        MediaGatewayAudioOps.TryParse(null, out _).Should().BeFalse();
        MediaGatewayAudioOps.TryParse("  ", out _).Should().BeFalse();
    }

    [Fact]
    public void БелыйСписокКлючейArgsПоОперации()
    {
        // Ровно те ключи, что читает сборка local-media; лишний ключ — отказ валидации
        var expected = new Dictionary<string, string[]>
        {
            ["speech"] = ["text", "engine", "language", "voice", "speaker", "expressiveness"],
            ["music-generate"] = ["engine", "lyrics", "duration_seconds", "language", "bpm", "key"],
            ["music-edit"] = ["task", "engine", "lyrics", "strength", "track", "tracks", "start_seconds", "end_seconds"],
            ["separate"] = ["mode", "format"],
            ["transcribe"] = ["language"],
            ["enhance"] = ["mode", "model"],
            ["to-midi"] = [],
            ["sfx"] = ["engine", "duration_seconds"],
            ["video-to-audio"] = ["engine"],
        };

        foreach (var (op, keys) in expected)
        {
            MediaGatewayAudioOps.AllowedArgs(op).Should().BeEquivalentTo(keys, because: $"набор ключей операции «{op}»");
            foreach (var key in keys)
                MediaGatewayAudioOps.IsArgAllowed(op, key).Should().BeTrue();
        }

        // Ключ чужой операции, ссылка на вход и поля, которых в v2 нет
        MediaGatewayAudioOps.IsArgAllowed(MediaGatewayAudioOps.Speech, "bpm").Should().BeFalse();
        MediaGatewayAudioOps.IsArgAllowed(MediaGatewayAudioOps.Speech, "reference").Should().BeFalse();
        MediaGatewayAudioOps.IsArgAllowed(MediaGatewayAudioOps.Speech, "reference_text").Should().BeFalse();
        MediaGatewayAudioOps.IsArgAllowed(MediaGatewayAudioOps.MusicGenerate, "abc").Should().BeFalse();
        MediaGatewayAudioOps.IsArgAllowed(MediaGatewayAudioOps.Enhance, "reference").Should().BeFalse();
        MediaGatewayAudioOps.IsArgAllowed(MediaGatewayAudioOps.ToMidi, "language").Should().BeFalse();
        MediaGatewayAudioOps.IsArgAllowed(MediaGatewayAudioOps.Separate, "audios").Should().BeFalse();
        MediaGatewayAudioOps.IsArgAllowed(MediaGatewayAudioOps.VideoToAudio, "voice_model").Should().BeFalse();
        MediaGatewayAudioOps.IsArgAllowed("clone", "text").Should().BeFalse();
    }

    [Fact]
    public void ФайлРезультатаНесётРольИПараметрыВидео()
    {
        var stem = new MediaGatewayResultFile("audio/mpeg", [1, 2, 3], Role: LocalAudioRoles.Stem("vocals"));
        var stemJson = JsonSerializer.Serialize(stem, WireJson);
        stemJson.Should().Contain("\"role\"").And.Contain("stem:vocals");

        var video = new MediaGatewayResultFile("video/mp4", [4, 5], HasSound: true, Width: 1344, Height: 768);
        var videoJson = JsonSerializer.Serialize(video, WireJson);
        videoJson.Should().Contain("\"hasSound\"").And.Contain("\"width\"").And.Contain("\"height\"");

        // Обратная совместимость v1: старый набор полей работает, новые остаются null (main, без размеров)
        var image = new MediaGatewayResultFile("image/png", [1]);
        image.Role.Should().BeNull();
        image.HasSound.Should().BeNull();
        image.Width.Should().BeNull();
        image.Height.Should().BeNull();
    }

    [Fact]
    public void НовыеDTOv2НеНесутГрафаПутиPromptId()
    {
        foreach (var json in new[]
                 {
                     JsonSerializer.Serialize(SampleVideo, WireJson),
                     JsonSerializer.Serialize(SampleAudio, WireJson),
                 })
            foreach (var forbidden in ForbiddenInJson)
                json.Contains(forbidden, StringComparison.OrdinalIgnoreCase)
                    .Should().BeFalse(because: $"протокол не передаёт «{forbidden}» наружу (ADR-044 §5)");

        foreach (var type in new[]
                 {
                     typeof(MediaGatewayVideoSubmitRequest),
                     typeof(MediaGatewayAudioSubmitRequest),
                     typeof(MediaGatewayResultFile),
                 })
            foreach (var name in type.GetProperties().Select(p => p.Name))
                foreach (var forbidden in ForbiddenInNames)
                    name.Contains(forbidden, StringComparison.OrdinalIgnoreCase)
                        .Should().BeFalse(because: $"свойство «{name}» типа {type.Name} — контрабанда в контракте");

        // Биометрия и внешние ссылки: клон голоса, обучение голоса и монтаж по кускам вне v2 —
        // поле с таким именем в аудио-заявке обязано красить этот сторож (ADR-044 §9)
        foreach (var name in typeof(MediaGatewayAudioSubmitRequest).GetProperties().Select(p => p.Name))
            foreach (var forbidden in ForbiddenInAudioNames)
                name.Contains(forbidden, StringComparison.OrdinalIgnoreCase)
                    .Should().BeFalse(because: $"свойство «{name}» типа MediaGatewayAudioSubmitRequest — "
                        + $"биометрия или внешняя ссылка вне v2 (ADR-044 §9)");
    }

    [Fact]
    public void МестаПримененияСовпадаютСКлючамиCore()
    {
        MediaGatewayProtocol.KindImageEditor.Should().Be("image-editor");
        MediaGatewayProtocol.KindPersonaAvatar.Should().Be("persona-avatar");
    }

    // Тип модели заявки (§Д2): null/пусто — изображение (умолчание v1), известные три типа
    // принимаются, чужой — отказ валидации
    [Fact]
    public void РазборТипаМодели_УмолчаниеИзображение_ЧужоеОтвергается()
    {
        MediaGatewayProtocol.TryParseMediaType(null, out var def).Should().BeTrue();
        def.Should().Be(MediaGatewayProtocol.MediaTypeImage);
        MediaGatewayProtocol.TryParseMediaType("  ", out var blank).Should().BeTrue();
        blank.Should().Be(MediaGatewayProtocol.MediaTypeImage);

        MediaGatewayProtocol.TryParseMediaType("IMAGE", out var image).Should().BeTrue();
        image.Should().Be(MediaGatewayProtocol.MediaTypeImage);
        MediaGatewayProtocol.TryParseMediaType("video", out var video).Should().BeTrue();
        video.Should().Be(MediaGatewayProtocol.MediaTypeVideo);
        MediaGatewayProtocol.TryParseMediaType("audio", out var audio).Should().BeTrue();
        audio.Should().Be(MediaGatewayProtocol.MediaTypeAudio);

        MediaGatewayProtocol.TryParseMediaType("3d", out _).Should().BeFalse();
    }

    [Fact]
    public void РазборОперацииЗнаетТриИмяИЧужоеОтвергает()
    {
        MediaGatewayProtocol.TryParseOp(MediaGatewayProtocol.OpGenerate, out var generate).Should().BeTrue();
        generate.Should().Be(LocalImageOp.Generate);
        MediaGatewayProtocol.TryParseOp(MediaGatewayProtocol.OpEdit, out var edit).Should().BeTrue();
        edit.Should().Be(LocalImageOp.Edit);
        MediaGatewayProtocol.TryParseOp(MediaGatewayProtocol.OpFaceDetail, out var faceDetail).Should().BeTrue();
        faceDetail.Should().Be(LocalImageOp.FaceDetail);

        // Незнакомое значение — отказ валидации, а не умолчание
        MediaGatewayProtocol.TryParseOp("upscaler", out _).Should().BeFalse();
        MediaGatewayProtocol.TryParseOp(null, out _).Should().BeFalse();
    }
}