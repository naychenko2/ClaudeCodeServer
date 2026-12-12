using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.VideoEditor;
using ClaudeHomeServer.Services.VideoEditor.Catalog;
using ClaudeHomeServer.Services.VideoEditor.Contracts;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Services.VideoEditor.Tests.Contracts;

// Пример из ADR-022 ↔ контракт, туда и обратно: каждый пример раздела «Контракты» десериализуется в тип из
// заголовка и сериализуется обратно в тот же JSON (переименованное или потерянное поле даёт расхождение);
// обратно — у каждого типа из списка обязан быть пример. Вложенные типы покрыты примерами родителей
public sealed class VideoContractExamplesTests
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    // Имя в заголовке ADR → тип контракта. Типы без записи здесь вложенные и проверяются через родителей
    internal static readonly IReadOnlyDictionary<string, Type> Covered = new Dictionary<string, Type>
    {
        ["FrameRef (image)"] = typeof(FrameRef),
        ["FrameRef (file)"] = typeof(FrameRef),
        [nameof(VideoSceneSettingsDto)] = typeof(VideoSceneSettingsDto),
        [nameof(VideoClipVersionDto)] = typeof(VideoClipVersionDto),
        [nameof(VideoLaunchDto)] = typeof(VideoLaunchDto),
        [nameof(VideoSceneStaleDto)] = typeof(VideoSceneStaleDto),
        [nameof(VideoFocusDto)] = typeof(VideoFocusDto),
        [nameof(VideoPrefsDto)] = typeof(VideoPrefsDto),
        [nameof(VideoCatalogDto)] = typeof(VideoCatalogDto),
        [nameof(VideoSceneDto)] = typeof(VideoSceneDto),
        [nameof(VideoThreadsStateDto)] = typeof(VideoThreadsStateDto),
        [nameof(VideoStateDto)] = typeof(VideoStateDto),
        [nameof(VideoSceneCreateRequest)] = typeof(VideoSceneCreateRequest),
        [nameof(VideoSceneFocusRequest)] = typeof(VideoSceneFocusRequest),
        [nameof(VideoSceneSettingsRequest)] = typeof(VideoSceneSettingsRequest),
        [nameof(VideoSceneCurrentRequest)] = typeof(VideoSceneCurrentRequest),
        [nameof(VideoJobDto)] = typeof(VideoJobDto),
        [nameof(VideoQuoteRequest)] = typeof(VideoQuoteRequest),
        [nameof(VideoQuoteResponse)] = typeof(VideoQuoteResponse),
        [nameof(RetryQuote)] = typeof(RetryQuote),
        [nameof(VideoLaunchRequest)] = typeof(VideoLaunchRequest),
        [nameof(VideoLaunchResult)] = typeof(VideoLaunchResult),
        [nameof(VideoUpscaleRetryResult)] = typeof(VideoUpscaleRetryResult),
        [nameof(SaveSceneRequest)] = typeof(SaveSceneRequest),
        [nameof(SaveSceneResult)] = typeof(SaveSceneResult),
        [nameof(FilmDocument)] = typeof(FilmDocument),
        [nameof(FilmSummaryDto)] = typeof(FilmSummaryDto),
        [nameof(FilmStateDto)] = typeof(FilmStateDto),
        [nameof(FilmCreateRequest)] = typeof(FilmCreateRequest),
        [nameof(FilmPatch)] = typeof(FilmPatch),
        [nameof(FilmBuildStatusDto)] = typeof(FilmBuildStatusDto),
        [nameof(FilmMusicRequest)] = typeof(FilmMusicRequest),
        [nameof(FilmMusicDraftDto)] = typeof(FilmMusicDraftDto),
        [nameof(VideoFormatLockedError)] = typeof(VideoFormatLockedError),
        [nameof(VideoFramesPreviewRequest)] = typeof(VideoFramesPreviewRequest),
        [nameof(VideoFramesPreviewDto)] = typeof(VideoFramesPreviewDto),
        [nameof(VideoEditProgressMessage)] = typeof(VideoEditProgressMessage),
        [nameof(VideoThreadChangedMessage)] = typeof(VideoThreadChangedMessage),
        [nameof(VideoFilmChangedMessage)] = typeof(VideoFilmChangedMessage),
        [nameof(VideoPrefsChangedMessage)] = typeof(VideoPrefsChangedMessage),
    };

    public static TheoryData<string> Names()
    {
        var data = new TheoryData<string>();
        foreach (var name in Covered.Keys) data.Add(name);
        return data;
    }

    [Theory]
    [MemberData(nameof(Names))]
    public void Пример_из_ADR_проходит_туда_и_обратно(string name)
    {
        var examples = ReadExamples();
        examples.Should().ContainKey(name, "у каждого контракта в ADR-022 обязан быть пример");

        var original = JsonNode.Parse(examples[name])!;
        var value = JsonSerializer.Deserialize(examples[name], Covered[name], Options);
        value.Should().NotBeNull();
        var back = JsonSerializer.SerializeToNode(value, Covered[name], Options);

        JsonNode.DeepEquals(original, back).Should().BeTrue(
            $"пример «{name}» и сериализация типа разошлись.\nПример: {original}\nТип:    {back}");
    }

    // Новые поля контракта «Формата» названы в ADR дословно: shotEta в примере котировки, upscaleCancelled в описании версии
    [Fact]
    public void Котировка_отдаёт_shotEta_рядом_с_upscaleEta_а_версия_описывает_upscaleCancelled()
    {
        var price = JsonNode.Parse(ReadExamples()[nameof(VideoQuoteResponse)])!["price"]!;
        price["shotEta"]!.GetValue<int>().Should().Be(330);
        price["upscaleEta"]!.GetValue<int>().Should().Be(915);
        price["eta"]!.GetValue<int>().Should().Be(330 + 915, "eta остаётся суммой для совместимости");
        File.ReadAllText(FindAdr()).Should().Contain("\"upscaleCancelled\": true");
    }

    [Fact]
    public void В_ADR_нет_примеров_без_типа()
    {
        ReadExamples().Keys.Should().BeSubsetOf(Covered.Keys);
    }

    // TextOnly (каталог ADR-022): признак получают только модели без первого кадра (Caps.FirstFrame=false);
    // у остальных поле не пишется. Модели — тестовые стабы, проверка независима от каталогов поставщиков
    [Fact]
    public void Каталог_выдаёт_textOnly_для_модели_без_кадра()
    {
        var models = VideoCatalogView.Build([new StubEngine()], new VideoEditScope("s", new Project { Id = "p", RootPath = "/p" }))
            .Providers.Single().Models;

        models.Single(m => m.Id == "text").TextOnly.Should().BeTrue();
        models.Single(m => m.Id == "frame").TextOnly.Should().BeNull();

        var json = JsonSerializer.SerializeToNode(models.Single(m => m.Id == "text"), Options)!;
        json["textOnly"]!.GetValue<bool>().Should().BeTrue("при FirstFrame=false сериализуется textOnly:true");
        JsonSerializer.SerializeToNode(models.Single(m => m.Id == "frame"), Options)!.AsObject()
            .ContainsKey("textOnly").Should().BeFalse("у старых моделей формат сохранён: null-поле не пишется");
        File.ReadAllText(FindAdr()).Should().Contain("\"textOnly\": true", "пример ADR-022 показывает поле у текстовой модели");
    }

    // Поставщик-стаб с двумя тестовыми моделями: «text» (кадров не берёт) и «frame» (обычная)
    private sealed class StubEngine : IVideoEngine
    {
        public string Key => "local";
        public string Label => "Локальные модели";
        public string PriceUnit => VideoPriceUnits.Free;
        public bool Enabled => true;
        public IReadOnlyList<VideoModelInfo> Models { get; } =
        [
            new("text", "Текстовая", new VideoCaps([5], ["16:9"], true, false, VideoLicense.NotStated, VideoPriceUnits.Free, FirstFrame: false)),
            new("frame", "С кадром", new VideoCaps([5], ["16:9"], true, false, VideoLicense.NotStated, VideoPriceUnits.Free)),
        ];
        public Task<VideoResult> RunAsync(VideoRequest req, IProgress<VideoProgress> progress, CancellationToken ct) =>
            throw new NotSupportedException();
        public Task<bool> CancelRemoteAsync(string remoteId, CancellationToken ct) => Task.FromResult(false);
    }

    private static Dictionary<string, string> ReadExamples()
    {
        // на Windows git выдаёт ADR с CRLF (autocrlf), а разбор ниже ждёт голый \n
        var text = File.ReadAllText(FindAdr()).Replace("\r\n", "\n");
        var section = text[text.IndexOf("## Контракты", StringComparison.Ordinal)..];
        var result = new Dictionary<string, string>();
        foreach (Match m in Regex.Matches(section, @"####\s+(?<name>[^\n]+)\n+```json\n(?<json>.*?)\n```", RegexOptions.Singleline))
            result[m.Groups["name"].Value.Trim()] = m.Groups["json"].Value;
        return result;
    }

    private static string FindAdr()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var path = Path.Combine(dir.FullName, "docs", "adr", "ADR-022-video-editor.md");
            if (File.Exists(path)) return path;
        }
        throw new FileNotFoundException("ADR-022-video-editor.md не найден выше каталога тестов");
    }
}
