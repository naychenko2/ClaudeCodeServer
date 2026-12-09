using System.Diagnostics;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Images;
using ClaudeHomeServer.Services.Media;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Локальный драйвер генерации аватаров (LocalImageGenerator, ключ "local"): опрос шва
// ILocalImageMedia до терминального состояния, пустой результат при Failed/потолке/Busy
// (инициалы, догоняет ImageBackfillService), Origin задачи аватара и инвариант
// «local не входит в Автоматически» (Validate при выключенном шве).
public class LocalImageGeneratorTests
{
    private const string Avatar = ImagePlaces.PersonaAvatar;

    // Фейковый шов: Submit отдаёт заготовленный ответ, PollAsync — по номеру опроса
    private sealed class FakeLocalMedia : ILocalImageMedia
    {
        public bool ConfiguredValue { get; set; } = true;
        public bool Configured => ConfiguredValue;
        public bool Available => ConfiguredValue;

        public LocalImageRequest? LastRequest { get; private set; }
        public int SubmitCalls { get; private set; }
        public LocalImageSubmitted SubmitResult { get; set; } = new("ticket-1", 0, null, null);
        public Exception? SubmitThrows { get; set; }

        // Ответ на каждый опрос по его номеру (с 1): по умолчанию — вечно Running
        public Func<int, LocalImagePoll> PollAnswer { get; set; } =
            _ => new LocalImagePoll(LocalImageState.Running, 0, [], null);
        public int PollCalls { get; private set; }

        public Task<int?> QueueLengthAsync(CancellationToken ct) => Task.FromResult<int?>(0);
        public Task<IReadOnlyList<string>?> ListLorasAsync(CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<string>?>(null);
        public int? EtaSeconds(LocalImageOp op, int count, int images) => null;

        // Хук после успешного Submit: для теста отмены вызывающего (отмена должна прийтись
        // на момент ПОСЛЕ приёма задачи в очередь и ДО первого опроса)
        public Action? OnSubmitted { get; set; }

        public Task<LocalImageSubmitted> SubmitAsync(LocalImageRequest request, CancellationToken ct)
        {
            SubmitCalls++;
            LastRequest = request;
            if (SubmitThrows is not null)
                return Task.FromException<LocalImageSubmitted>(SubmitThrows);
            OnSubmitted?.Invoke();
            return Task.FromResult(SubmitResult);
        }

        public Task<LocalImagePoll> PollAsync(string ticket, CancellationToken ct)
        {
            PollCalls++;
            return Task.FromResult(PollAnswer(PollCalls));
        }

        public Task<bool> CancelAsync(string ticket, CancellationToken ct) => Task.FromResult(false);
    }

    private static LocalImageGenerator Gen(FakeLocalMedia media) =>
        new(media, NullLogger<LocalImageGenerator>.Instance);

    private static string NewTempDir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs_localimg_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static ImageGenerationSettingsStore Store(string tempDir)
    {
        var values = new Dictionary<string, string?> { ["DataPath"] = Path.Combine(tempDir, "projects.json") };
        return new ImageGenerationSettingsStore(new ConfigurationBuilder().AddInMemoryCollection(values).Build());
    }

    [Fact]
    public async Task Completed_ОтдаётКартинкиИСтавитГенерациюБезОбразцов()
    {
        var media = new FakeLocalMedia
        {
            PollAnswer = _ => new LocalImagePoll(LocalImageState.Completed, null,
                [new LocalImageFile([1, 2, 3], "image/png")], null),
        };
        var gen = Gen(media);
        gen.PollInterval = TimeSpan.FromMilliseconds(10);

        var result = await gen.GenerateManyAsync("кот", 1, LocalImageModels.Turbo,
            CancellationToken.None, "u-1", "proj-1");

        Assert.Single(result.Images);
        Assert.Equal([1, 2, 3], result.Images[0].Bytes);
        Assert.Equal("image/png", result.Images[0].ContentType);
        // Запрос в очередь: генерация по тексту, без образцов, модель проброшена
        Assert.Equal(LocalImageOp.Generate, media.LastRequest!.Op);
        Assert.Empty(media.LastRequest.Images);
        Assert.Equal("кот", media.LastRequest.Prompt);
        Assert.Equal(LocalImageModels.Turbo, media.LastRequest.Model);
        Assert.Equal(1, media.LastRequest.Count);
    }

    [Fact]
    public async Task Failed_ПустойРезультатБезИсключения()
    {
        var media = new FakeLocalMedia
        {
            PollAnswer = _ => new LocalImagePoll(LocalImageState.Failed, null, [], "ComfyUI завершил ошибкой"),
        };
        var gen = Gen(media);
        gen.PollInterval = TimeSpan.FromMilliseconds(10);

        var result = await gen.GenerateManyAsync("кот", 1, null);

        Assert.Empty(result.Images);
        Assert.True(media.PollCalls >= 1);
    }

    [Fact]
    public async Task НеУложилсяВПотолок_ПустойРезультатИНеВиснетДольшеПотолка()
    {
        // Опрос вечно Running: решает потолок ожидания (инициалы, а не вечное ожидание)
        var media = new FakeLocalMedia();
        var gen = Gen(media);
        gen.TotalTimeout = TimeSpan.FromMilliseconds(300);
        gen.PollInterval = TimeSpan.FromMilliseconds(50);

        var sw = Stopwatch.StartNew();
        var result = await gen.GenerateManyAsync("кот", 1, null);
        sw.Stop();

        Assert.Empty(result.Images);
        Assert.True(sw.Elapsed < TimeSpan.FromMilliseconds(1300),
            $"тест провисел дольше потолка + 1с: {sw.Elapsed}");
        Assert.True(media.PollCalls > 0, "опрос не начинался — потолок сработал до первого poll");
    }

    [Fact]
    public async Task ОтменаВызывающего_ПробрасываетсяИОпросНеПродолжается()
    {
        // Инвариант К7: отмена вызывающего — не «наша ошибка» (в отличие от своего потолка):
        // GenerateManyAsync обязана пробросить OperationCanceledException наружу, а не
        // превратить её в пустой результат, и дальнейших опросов быть не должно.
        // Отмена прийтись на момент после успешного SubmitAsync и до первого PollAsync.
        var cts = new CancellationTokenSource();
        var media = new FakeLocalMedia
        {
            // Completed с картинкой: если отмена «проглотится», тест получит результат, а не бросок
            PollAnswer = _ => new LocalImagePoll(LocalImageState.Completed, null,
                [new LocalImageFile([1], "image/png")], null),
            OnSubmitted = cts.Cancel,
        };
        var gen = Gen(media);
        gen.PollInterval = TimeSpan.FromMilliseconds(10);

        // TaskCanceledException — наследник OperationCanceledException (бросает Task.Delay
        // по отменённому токену), поэтому ThrowsAny, а не Throws с точным типом
        await Assert.ThrowsAnyAsync<OperationCanceledException>(
            () => gen.GenerateManyAsync("кот", 1, null, cts.Token, "u-1", "proj-1"));

        Assert.Equal(1, media.SubmitCalls);
        Assert.Equal(0, media.PollCalls);
    }

    // R-Р47 замечание 3: подсказка шлюза «повтори через N с» задаёт паузу следующего опроса.
    // Если цикл её игнорирует, второй опрос придёт через PollInterval=10 мс и тест это поймает
    [Fact]
    public async Task ЛимитЧастотыШлюза_СледующийОпросЖдётRetryAfter()
    {
        var media = new FakeLocalMedia
        {
            PollAnswer = n => n == 1
                ? new LocalImagePoll(LocalImageState.Running, null, [], null,
                    "Лимит частоты шлюза: повторите через 1 с", RetryAfterSeconds: 1)
                : new LocalImagePoll(LocalImageState.Completed, null,
                    [new LocalImageFile([1], "image/png")], null),
        };
        var gen = Gen(media);
        gen.PollInterval = TimeSpan.FromMilliseconds(10);

        var sw = Stopwatch.StartNew();
        var result = await gen.GenerateManyAsync("кот", 1, null);
        sw.Stop();

        Assert.Single(result.Images);
        Assert.Equal(2, media.PollCalls);
        Assert.True(sw.Elapsed >= TimeSpan.FromMilliseconds(900),
            $"второй опрос не ждал Retry-After: {sw.Elapsed}");
    }

    [Fact]
    public async Task ЗанятаяОчередьBusy_ПустойРезультатБезОпроса()
    {
        var media = new FakeLocalMedia
        {
            SubmitResult = LocalImageSubmitted.Fail("Очередь локальной видеокарты занята", busy: true),
        };
        var gen = Gen(media);

        var result = await gen.GenerateManyAsync("кот", 1, null);

        Assert.Empty(result.Images);
        Assert.Equal(0, media.PollCalls);
    }

    [Fact]
    public async Task ШовБросилИсключение_ПустойРезультатБезПроброса()
    {
        // Стенд или шов недоступен исключением — наружу пустой результат, не исключение
        var media = new FakeLocalMedia { SubmitThrows = new InvalidOperationException("стенд лёг") };
        var gen = Gen(media);

        var result = await gen.GenerateManyAsync("кот", 1, null);

        Assert.Empty(result.Images);
    }

    [Fact]
    public async Task НеНастроен_ПустойРезультатБезОтправкиВОчередь()
    {
        var media = new FakeLocalMedia { ConfiguredValue = false };
        var gen = Gen(media);

        Assert.False(gen.Enabled);
        Assert.Empty((await gen.GenerateManyAsync("кот", 1, null)).Images);
        Assert.Equal(0, media.SubmitCalls);
    }

    [Fact]
    public async Task OriginЗадачиАватара_ВидИВладелецВызывающего()
    {
        var media = new FakeLocalMedia
        {
            PollAnswer = _ => new LocalImagePoll(LocalImageState.Completed, null,
                [new LocalImageFile([1], "image/png")], null),
        };
        var gen = Gen(media);
        gen.PollInterval = TimeSpan.FromMilliseconds(10);

        await gen.GenerateManyAsync("кот", 1, null, CancellationToken.None, "u-1", "proj-1");

        var origin = media.LastRequest!.Origin;
        Assert.NotNull(origin);
        Assert.Equal("persona-avatar", origin.Kind);
        Assert.Equal("u-1", origin.OwnerId);
        Assert.Equal(LocalJobOrigin.SourceLocalMedia, origin.Source);
        Assert.Equal("proj-1", origin.ProjectId);
    }

    [Fact]
    public void Validate_LocalТолькоКогдаШовНастроен()
    {
        // Явный выбор local для места: принимается только при ILocalImageMedia.Configured
        var media = new FakeLocalMedia { ConfiguredValue = false };
        var gen = Gen(media);
        var service = new ImageGenerationService([gen], Store(NewTempDir()));

        var error = service.Validate(Avatar, "local");
        Assert.NotNull(error);

        media.ConfiguredValue = true;
        Assert.Null(service.Validate(Avatar, "local"));
    }

    [Fact]
    public void LocalНеУчаствуетВAuto()
    {
        // Инвариант К7: AutoEligible = false — auto-ветка Resolve не возьмёт его
        // даже при Enabled = true (проверяется в ImageGenerationServiceTests)
        Assert.False(Gen(new FakeLocalMedia()).AutoEligible);
    }

    [Fact]
    public void ВсеМоделиПикераЗнаныШвом()
    {
        // Пикер не должен предлагать то, что SubmitAsync отвергнет как «неизвестная модель»
        var gen = Gen(new FakeLocalMedia());
        Assert.NotEmpty(gen.Models);
        foreach (var model in gen.Models)
            Assert.True(LocalImageModels.IsKnown(model.Id), $"модель «{model.Id}» неизвестна шву");
    }
}