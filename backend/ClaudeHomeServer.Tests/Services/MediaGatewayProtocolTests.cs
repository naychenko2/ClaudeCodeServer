using System.Text.Json;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Контракт протокола медиа-шлюза v1 (К1, ADR-044): DTO несут ни графа, ни пути, ни
/// prompt_id — наружу едет только байтовый шов. Сторож инварианта на уровне сериализации
/// и имён свойств; поведенческая валидация полей — за контроллером шлюза (К3).
/// </summary>
public class MediaGatewayProtocolTests
{
    // Подстрок-контрабанда в JSON: wire-формат протокола не передаёт ни графа, ни пути, ни prompt_id
    private static readonly string[] ForbiddenInJson = ["graph", "path", "prompt_id"];

    // В именах свойств критерий К1 говорит PromptId (без подчёркивания) — проверяем и тот, и другой вид
    private static readonly string[] ForbiddenInNames = ["graph", "path", "promptid", "prompt_id"];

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
    public void ВерсияИПотолокТелаВПротоколеV1()
    {
        MediaGatewayProtocol.Version.Should().Be("1");
        // 32–64 МиБ: под редактор с образцами (холст + до 16 картинок, base64 +треть)
        MediaGatewayProtocol.MaxRequestBytes.Should().BeInRange(32 * 1024 * 1024, 64 * 1024 * 1024);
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