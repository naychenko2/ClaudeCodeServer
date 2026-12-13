using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Images;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Images;

// Аватары специальностей (эпик 95956633, шаг 3): загрузка с кропом, перекроп, явная
// генерация кандидатов, выбор и сброс. Ключевые инварианты шага: операции меняют
// ТОЛЬКО выбранную специальность; генерация не трогает состояние до выбора; трата
// атрибутируется вызвавшему; сброс снимает состояние и удаляет файлы; ключ с путями
// отклоняется.
public class SpecialtyAvatarServiceTests : IDisposable
{
    private readonly string _tempDir;
    private readonly IConfiguration _config;

    // Минимальный «PNG»: валидная сигнатура + произвольный хвост (валидация — по magic bytes)
    private static byte[] FakePng() =>
        [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4, 5, 6, 7, 8];

    public SpecialtyAvatarServiceTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "ccs_spavatar_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            })
            .Build();
    }

    public void Dispose()
    {
        GC.SuppressFinalize(this);
        try { if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true); } catch { }
    }

    // Загружаемый файл-заглушка: у ручного FormFile сеттер ContentType падает с NRE
    // вне HTTP-контекста, а сервису нужен ровно этот контракт (валидация magic bytes
    // и копирование в файл)
    private sealed class StubFile(string fileName, string contentType) : IFormFile
    {
        public string ContentDisposition => "";
        public string ContentType { get; } = contentType;
        public IHeaderDictionary Headers { get; } = new HeaderDictionary();
        public long Length => FakePng().Length;
        public string Name => "file";
        public string FileName => fileName;

        public void CopyTo(Stream target) => target.Write(FakePng());

        public Task CopyToAsync(Stream target, CancellationToken cancellationToken = default)
        {
            target.Write(FakePng());
            return Task.CompletedTask;
        }

        public Stream OpenReadStream() => new MemoryStream(FakePng());
    }

    private static IFormFile PngForm(string name = "file.png") => new StubFile(name, "image/png");

    private SpecialtyAvatarService Service(ImageGenerationService? images = null) =>
        new(NewStore(), images ?? new ImageGenerationService([], new ImageGenerationSettingsStore(_config)),
            NullLogger<SpecialtyAvatarService>.Instance);

    private SpecialtyAvatarStore NewStore() =>
        new(_config, NullLogger<SpecialtyAvatarStore>.Instance);

    private string KeyDir(string key) => Path.Combine(_tempDir, "specialty-avatars", key);

    // Генератор, отдающий картинок столько, сколько попросил вызывающий
    // (для проверки пути «генерация → кандидаты»)
    private sealed class CountingGenerator : IImageGenerator
    {
        public string Key => "fal";
        public string DisplayName => "fal";
        public bool Enabled => true;
        public IReadOnlyList<ImageModelInfo> Models => [];
        public int Calls { get; private set; }
        public string? LastPrompt { get; private set; }

        public Task<ImageGenerationResult> GenerateManyAsync(
            string prompt, int count, string? model, CancellationToken ct = default,
            string? ownerId = null, string? projectId = null)
        {
            Calls++;
            LastPrompt = prompt;
            var images = Enumerable.Range(0, count)
                .Select(_ => new GeneratedImage(FakePng(), "image/png"))
                .ToList();
            return Task.FromResult(new ImageGenerationResult(images, null));
        }
    }

    private sealed class CapturingSpend : ClaudeHomeServer.Services.Spend.ISpendCollector
    {
        public List<SpendRecord> Records { get; } = [];
        public void Record(SpendRecord record) { lock (Records) Records.Add(record); }
    }

    // --- Загрузка ---

    [Fact]
    public async Task Upload_КладётФайлыISостояние_МеняетТолькоВыбраннуюСпециальность()
    {
        var service = Service();

        var (error, state) = await service.UploadAsync("designer", PngForm("original.png"),
            PngForm("avatar.png"), """{"scale":2,"offsetX":10,"offsetY":-5}""");

        error.Should().BeNull();
        state!.Key.Should().Be("designer");
        state.ImageFile.Should().StartWith("avatar-").And.EndWith(".png");
        state.OriginalFile.Should().StartWith("original-").And.EndWith(".png");
        state.Crop!.Scale.Should().Be(2);

        File.Exists(Path.Combine(KeyDir("designer"), state.ImageFile)).Should().BeTrue();
        File.Exists(Path.Combine(KeyDir("designer"), state.OriginalFile!)).Should().BeTrue();

        // Соседние специальности не тронуты: ни состояния, ни каталогов
        service.StateOf("reviewer").Should().BeNull();
        Directory.Exists(KeyDir("reviewer")).Should().BeFalse();
        Directory.Exists(KeyDir("planner")).Should().BeFalse();
    }

    [Fact]
    public async Task Upload_ПовторнаяЗамена_СтарыеФайлыУдаляются()
    {
        var service = Service();
        var (_, first) = await service.UploadAsync("designer", PngForm(), PngForm(), null);

        var (_, second) = await service.UploadAsync("designer", PngForm(), PngForm(), null);

        second!.ImageFile.Should().NotBe(first!.ImageFile);
        File.Exists(Path.Combine(KeyDir("designer"), second.ImageFile)).Should().BeTrue();
        File.Exists(Path.Combine(KeyDir("designer"), first.ImageFile)).Should().BeFalse("старый аватар удалён");
        File.Exists(Path.Combine(KeyDir("designer"), first.OriginalFile!)).Should().BeFalse("старый исходник удалён");
        service.StateOf("designer")!.ImageFile.Should().Be(second.ImageFile);
    }

    [Fact]
    public async Task Upload_НеИзображение_ОтказISостоянияНет()
    {
        var service = Service();
        var bad = new StubFile("file.txt", "text/plain");

        var (error, state) = await service.UploadAsync("designer", bad, PngForm(), null);

        error.Should().NotBeNull("ContentType не из белого списка");
        state.Should().BeNull();
        service.StateOf("designer").Should().BeNull();
    }

    [Fact]
    public async Task Upload_НебезопасныйКлюч_Отказ()
    {
        var service = Service();

        var (error, _) = await service.UploadAsync("../evil", PngForm(), PngForm(), null);

        error.Should().Be("Неверный ключ специальности");
        Directory.Exists(Path.Combine(_tempDir, "evil")).Should().BeFalse();
    }

    // --- Перекроп ---

    [Fact]
    public async Task Recrop_БезСостояния_Отказ()
    {
        var service = Service();

        var (error, _) = await service.RecropAsync("designer", PngForm(), null);

        error.Should().Be("У специальности нет оригинала для перекропа");
    }

    [Fact]
    public async Task Recrop_ПослеВыбораКандидата_ОтказОригиналНеВосстанавливается()
    {
        var gen = new CountingGenerator();
        var service = Service(new ImageGenerationService([gen], new ImageGenerationSettingsStore(_config)));
        var (files, _) = await service.GenerateAsync("reviewer", "Ревьюер", null, null, null,
            "admin-1", "human", "admin-1");
        var sel = service.Select("reviewer", files![0]);
        sel.Error.Should().BeNull();

        var (error, _) = await service.RecropAsync("reviewer", PngForm(), null);

        error.Should().Be("У специальности нет оригинала для перекропа");
    }

    [Fact]
    public async Task Recrop_ПослеЗагрузки_МеняетОсновнойФайлISохраняетОригинал()
    {
        var service = Service();
        var (_, first) = await service.UploadAsync("designer", PngForm(), PngForm(), null);

        var (error, second) = await service.RecropAsync("designer", PngForm(), """{"scale":1.5}""");

        error.Should().BeNull();
        second!.ImageFile.Should().NotBe(first!.ImageFile);
        second.OriginalFile.Should().Be(first.OriginalFile, "исходник переживает перекроп");
        second.Crop!.Scale.Should().Be(1.5);
        File.Exists(Path.Combine(KeyDir("designer"), first.ImageFile)).Should().BeFalse();
        File.Exists(Path.Combine(KeyDir("designer"), second.OriginalFile!)).Should().BeTrue();
    }

    // --- Генерация ---

    [Fact]
    public async Task Generate_БезПровайдера_ОтказISостояниеНеМеняется()
    {
        var service = Service(); // ImageGenerationService без драйверов

        var (files, error) = await service.GenerateAsync("designer", "Дизайнер", "макеты", null, null,
            "admin-1", "human", "admin-1");

        files.Should().BeNull();
        error.Should().Be("Не удалось сгенерировать изображение");
        service.StateOf("designer").Should().BeNull("генерация не меняет аватар до выбора");
    }

    [Fact]
    public async Task Generate_СКандидатами_ПишетФайлыISостояниеНеТрогает()
    {
        var gen = new CountingGenerator();
        var service = Service(new ImageGenerationService([gen], new ImageGenerationSettingsStore(_config)));

        var (files, error) = await service.GenerateAsync("designer", "Дизайнер", "макеты и адаптив",
            null, 2, "admin-1", "human", "admin-1");

        error.Should().BeNull();
        files!.Count.Should().Be(2);
        files.Should().AllSatisfy(f => File.Exists(Path.Combine(KeyDir("designer"), "candidates", f)).Should().BeTrue());
        gen.LastPrompt.Should().Contain("Дизайнер", "штатный промпт берёт подпись специальности");
        gen.LastPrompt.Should().Contain("Paper collage", "стиль — бумажная аппликация комплекта");
        service.StateOf("designer").Should().BeNull("до выбора состояние не меняется");
    }

    [Fact]
    public async Task Generate_ТратаНаВызвавшего_БезПроекта()
    {
        var spend = new CapturingSpend();
        var gen = new CountingGenerator();
        var images = new ImageGenerationService([gen], new ImageGenerationSettingsStore(_config), null, spend);
        var service = Service(images);

        await service.GenerateAsync("designer", "Дизайнер", null, null, 1,
            "admin-1", Models.SpendInitiators.Human, "admin-1");

        spend.Records.Should().HaveCount(1);
        var record = spend.Records[0];
        record.OwnerId.Should().Be("admin-1", "трата — на вызвавшего админа");
        record.Initiator.Should().Be("human");
        record.ProjectId.Should().BeNull("специальности — общесистемная сущность");
        record.Generations.Should().Be(1);
    }

    [Fact]
    public async Task Generate_ПовторныйЗапрос_ПерекрываетПрошлыхКандидатов()
    {
        var gen = new CountingGenerator();
        var service = Service(new ImageGenerationService([gen], new ImageGenerationSettingsStore(_config)));

        await service.GenerateAsync("designer", "Дизайнер", null, null, 1, "a", "human", "a");
        var (second, _) = await service.GenerateAsync("designer", "Дизайнер", null, null, 1, "a", "human", "a");

        var cands = Directory.GetFiles(Path.Combine(KeyDir("designer"), "candidates"));
        cands.Should().HaveCount(1, "прошлая генерация перекрывается");
        File.Exists(Path.Combine(KeyDir("designer"), "candidates", second![0])).Should().BeTrue();
    }

    // --- Выбор ---

    [Fact]
    public async Task Select_КопируетКандидата_ЧиститКандидатовИПрежнийФайл()
    {
        var gen = new CountingGenerator();
        var service = Service(new ImageGenerationService([gen], new ImageGenerationSettingsStore(_config)));
        var (files, _) = await service.GenerateAsync("designer", "Дизайнер", null, null, null, "a", "human", "a");
        var (_, oldState) = await service.UploadAsync("designer", PngForm(), PngForm(), null);

        var result = service.Select("designer", files![0]);

        result.Found.Should().BeTrue();
        result.Error.Should().BeNull();
        var state = result.State!;
        state.OriginalFile.Should().BeNull("у кандидата нет исходника");
        state.Crop.Should().BeNull();
        File.Exists(Path.Combine(KeyDir("designer"), state.ImageFile)).Should().BeTrue();
        File.Exists(Path.Combine(KeyDir("designer"), oldState!.ImageFile)).Should().BeFalse("прежний аватар удалён");
        Directory.Exists(Path.Combine(KeyDir("designer"), "candidates")).Should().BeFalse("кандидаты сняты");
    }

    [Fact]
    public void Select_НеизвестныйФайл_КандидатНеНайден()
    {
        var service = Service();

        var result = service.Select("designer", "cand-nope.png");

        result.Found.Should().BeFalse("в HTTP это 404");
        result.Error.Should().Be("Кандидат не найден");
        result.State.Should().BeNull();
    }

    [Fact]
    public async Task Select_TraversalВнеПапкиКандидатов_КандидатНеНайден()
    {
        var gen = new CountingGenerator();
        var service = Service(new ImageGenerationService([gen], new ImageGenerationSettingsStore(_config)));
        var (_, uploaded) = await service.UploadAsync("designer", PngForm(), PngForm(), null);

        // Path.GetFileName сводит «..» к последнему сегменту: путь к основному файлу
        // (лежит НЕ в candidates/) сворачивается к имени внутри candidates, где файла
        // нет — выбрать файл вне папки кандидатов нельзя
        var result = service.Select("designer", $"../{uploaded!.ImageFile}");
        result.Found.Should().BeFalse();
    }

    // --- Сброс ---

    [Fact]
    public async Task Reset_СнимаетСостояниеИУдаляетФайлы()
    {
        var gen = new CountingGenerator();
        var service = Service(new ImageGenerationService([gen], new ImageGenerationSettingsStore(_config)));
        await service.UploadAsync("designer", PngForm(), PngForm(), null);
        await service.GenerateAsync("designer", "Дизайнер", null, null, null, "a", "human", "a");

        service.Reset("designer");

        service.StateOf("designer").Should().BeNull();
        Directory.Exists(KeyDir("designer")).Should().BeFalse("набор файлов специальности удалён");
    }

    [Fact]
    public void Reset_БезСостояния_Идемпотентен()
    {
        var service = Service();

        service.Reset("designer"); // не бросает
        service.StateOf("designer").Should().BeNull();
    }

    // --- Стор ---

    [Fact]
    public async Task Store_ПереживаетРестарт()
    {
        var service = Service();
        await service.UploadAsync("designer", PngForm(), PngForm(), """{"scale":3}""");

        // Новый стор с тем же конфигом читает то же состояние (рестарт процесса)
        var reloaded = Service();
        var state = reloaded.StateOf("designer");
        state!.ImageFile.Should().NotBeNullOrEmpty();
        state.Crop!.Scale.Should().Be(3);
        File.Exists(Path.Combine(KeyDir("designer"), state.ImageFile)).Should().BeTrue();
    }

    [Fact]
    public void Store_ФайлНовееКода_ПустоеСостояние()
    {
        // Файл со «завышенной» версией не применяется: пустое состояние безопаснее
        var file = Path.Combine(_tempDir, "specialty-avatars.json");
        File.WriteAllText(file, """{"Version":99,"States":[]}""");

        var store = new SpecialtyAvatarStore(_config, NullLogger<SpecialtyAvatarStore>.Instance);

        store.Get("designer").Should().BeNull();
    }
}