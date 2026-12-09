using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.MediaGateway;
using ClaudeHomeServer.Services.MediaHistory;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Реестр задач медиа-шлюза (К19): устойчивая уникальность id между запусками. Счётчик с нуля
/// при каждом старте процесса давал job-1, job-2 — совпадения с записями журнала
/// data/local-media-history прошлого запуска: читатель истории склеивает события по id,
/// и свежая задача наследовала время (enqueued/finished) и исход старой записи
/// (дефект 6548a427). Фикс — GUID вместо счётчика; для клиента id остаётся непрозрачной
/// строкой (контракт v1, ADR-044): клиент округляет его через submit → poll/cancel.
/// </summary>
public class MediaGatewayJobRegistryTests : IDisposable
{
    private readonly string _dataDir = Path.Combine(
        Path.GetTempPath(), "ccs_mgw_jobs_" + Guid.NewGuid().ToString("N"));
    private readonly ManualTime _time = new();

    public void Dispose()
    {
        try { if (Directory.Exists(_dataDir)) Directory.Delete(_dataDir, recursive: true); }
        catch (IOException) { }
    }

    // Origin задачи шлюза — как в контроллере (MediaGatewayController.SubmitValidatedAsync)
    private static LocalJobOrigin Origin(string jobId) =>
        new("gw:install-1", null, "image", "generate", Heavy: false,
            Source: LocalJobOrigin.SourceMediaGateway, SourceJobId: jobId);

    private ComfyRunHistory BuildHistory() =>
        new(NullServices.Instance, _time,
            new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dataDir, "projects.json"),
            }).Build(), NullLogger<ComfyRunHistory>.Instance);

    private MediaHistoryIndex BuildIndex() =>
        new(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dataDir, "projects.json"),
            }).Build(),
            new UserStore(
                new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(_dataDir, "projects.json"),
                }).Build(),
                new Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance),
            _time);

    // ─── Фикс: id устойчиво уникален между запусками ─────────────────────────────

    [Fact]
    public void ПерезапускРеестра_ПерваяЗадача_ПолучаетДругойId()
    {
        var first = new MediaGatewayJobRegistry().Add("install-1", "generate", null, "image", 30);
        var restarted = new MediaGatewayJobRegistry().Add("install-1", "generate", null, "image", 30);

        // Счётчик с нуля давал бы одинаковый «job-1» у обоих запусков
        first.Id.Should().NotBe(restarted.Id,
            "после рестарта id новой задачи обязан отличаться от id задачи прошлого запуска");
        first.Id.Should().NotBeNullOrWhiteSpace("id задачи — непрозрачная строка контракта v1");
        restarted.Id.Should().NotBeNullOrWhiteSpace();
    }

    // ─── Сценарий дефекта: поставил → рестарт → поставил → журнал не склеивает ──

    [Fact]
    public void ПослеРестарта_НоваяЗадача_НеНаследуетВремяИИсходСтаройЗаписи()
    {
        var enqueuedDetails = new LocalRunDetails("qwen-image", "", new LocalRunParams(Count: 1));

        // Запуск 1: задача поставлена и завершилась со сбоем — её enqueued/finished в журнале
        var registry1 = new MediaGatewayJobRegistry();
        var job1 = registry1.Add("install-1", "generate", null, "image", etaSeconds: 30);
        var history1 = BuildHistory();
        history1.Enqueued(job1.Id, Origin(job1.Id), enqueuedDetails);
        _time.Advance(TimeSpan.FromSeconds(120));
        history1.Finished(job1.Id, Origin(job1.Id), "failed", runSeconds: 120, error: "OOM");

        // «Рестарт»: свежий экземпляр реестра (нумерация заново с нуля) и тот же каталог
        // журнала; часы не обнуляем — в бою на диске лежат события прошлого запуска
        var registry2 = new MediaGatewayJobRegistry();
        var job2 = registry2.Add("install-1", "generate", null, "image", etaSeconds: 30);
        var history2 = BuildHistory();
        history2.Enqueued(job2.Id, Origin(job2.Id), enqueuedDetails);

        // Читатель истории: 7 файлов дня, склейка событий по id
        var index = BuildIndex();
        index.Load();

        // Новая задача: своё время постановки, без исхода — ничего от старой записи
        var fresh = index.Get(job2.Id);
        fresh.Should().NotBeNull("новая задача записана в журнал");
        fresh!.EnqueuedAt.Should().Be(_time.GetUtcNow(),
            "время постановки — от новой задачи, не от старой записи");
        fresh.FinishedAt.Should().BeNull("новая задача ещё идёт — исход старой не прилипает");
        fresh.Outcome.Should().BeNull("новая задача ещё идёт — исход старой не прилипает");
        fresh.RunSeconds.Should().BeNull();
        fresh.Error.Should().BeNull("текст ошибки старого сбоя не наследуется");

        // Старая запись не задета: её время и исход целы под своим id
        var old = index.Get(job1.Id);
        old.Should().NotBeNull("старая запись осталась в журнале под своим id");
        old!.EnqueuedAt.Should().Be(_time.GetUtcNow().AddSeconds(-120));
        old.FinishedAt.Should().NotBeNull();
        old.Outcome.Should().Be("failed");
        old.Error.Should().Be("OOM");
    }

    // ─── Вспомогательное ─────────────────────────────────────────────────────────

    // IServiceProvider без сервисов: карта из снимка /ccs/stats и индекс — null
    private sealed class NullServices : IServiceProvider
    {
        public static readonly NullServices Instance = new();
        public object? GetService(Type serviceType) => null;
    }

    // Фейковые часы: время двигает тест, а не сон; старт 2026-12-09 12:00 UTC
    private sealed class ManualTime : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 12, 9, 12, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan by) => _now += by;
    }
}
