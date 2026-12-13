using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.MediaGateway;
using ClaudeHomeServer.Services.MediaHistory;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Медиа-шлюз v2, видео (М3, ADR-044 §9): постановка/опрос/результат/отмена через шов
/// ILocalVideoMedia; белый список моделей (MediaGatewayVideoModels) валидирует заявку и
/// строит секцию видео в capabilities; AllowedKinds ключа отказывает без типа «video»;
/// потолки длительности и результата — отказ с текстом, а не 500. Швы — фейки: тикеты
/// ComfyUI («pid-…») наружу не утекают, id задачи — собственная нумерация шлюза.
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayVideoTests : IClassFixture<MediaGatewayVideoTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public FakeLocalVideoMedia Video { get; } = new();
        public FakeLocalImageMedia Image { get; } = new();

        public Hosts()
        {
            ExtraConfig["MediaGateway:Enabled"] = "true";
            ExtraServices = services =>
            {
                services.AddSingleton<ILocalVideoMedia>(Video);
                services.AddSingleton<ILocalImageMedia>(Image);
                // Шва звука в этом хосте нет: servedKinds проверяет фактическую доступность
                // (М5 добавил audio, тест М3 держит состав image+video без него)
                services.RemoveAll<ILocalAudioMedia>();
            };
        }
    }

    private readonly Hosts _factory;

    public MediaGatewayVideoTests(Hosts factory) => _factory = factory;

    // ── Постановка → опрос → результат ──────────────────────────────────────────

    [Fact]
    public async Task PostanovkaOprosRezultat_ProhodyatCherezSov()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync(video: true);
        using var client = KeyClient(key);

        var submit = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "девушка идёт по набережной",
            model = LocalVideoModels.MiniMaxH3,
            firstFrame = new byte[] { 1, 2, 3 },
            seconds = 5,
            size = "full",
        }));
        submit.StatusCode.Should().Be(HttpStatusCode.OK, "модель из белого списка с первым кадром принимается");
        var id = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        id.Should().NotBeNullOrEmpty();

        // До шва дошла ровно одна заявка; Origin выставил шлюз (вид video, владелец gw:<id>)
        var request = _factory.Video.Submitted.Should().ContainSingle().Subject;
        request.FirstFrame.Should().Equal(1, 2, 3);
        request.Model.Should().Be(LocalVideoModels.MiniMaxH3);
        request.Seconds.Should().Be(5);
        request.Origin.Should().NotBeNull();
        request.Origin!.Kind.Should().Be(MediaGatewayProtocol.MediaTypeVideo);
        request.Origin.OwnerId.Should().Be("gw:" + installId);
        request.Origin.Source.Should().Be(LocalJobOrigin.SourceMediaGateway);
        request.Origin.SourceJobId.Should().Be(id);

        // Опрос: пока задача в очереди — файлов нет
        var queued = await client.GetFromJsonAsync<JsonElement>($"/api/media-gw/v1/video/jobs/{id}");
        queued.GetProperty("state").GetString().Should().Be(MediaGatewayProtocol.StateQueued);
        queued.GetProperty("files").ValueKind.Should().Be(JsonValueKind.Null);

        // Съёмка завершилась: файл едет в ЭТОМ же ответе с ролью, звуком и размером
        _factory.Video.PollState = LocalVideoState.Completed;
        _factory.Video.Percent = 1;
        _factory.Video.File = new LocalVideoFile([9, 9, 9], "video/mp4", ".mp4",
            HasSound: true, Width: 1344, Height: 768);
        var done = await client.GetFromJsonAsync<JsonElement>($"/api/media-gw/v1/video/jobs/{id}");
        done.GetProperty("state").GetString().Should().Be(MediaGatewayProtocol.StateCompleted);
        var file = done.GetProperty("files").EnumerateArray().Should().ContainSingle().Subject;
        file.GetProperty("contentType").GetString().Should().Be("video/mp4");
        file.GetProperty("bytes").GetBytesFromBase64().Should().Equal(9, 9, 9);
        file.GetProperty("hasSound").GetBoolean().Should().BeTrue();
        file.GetProperty("width").GetInt32().Should().Be(1344);
        file.GetProperty("height").GetInt32().Should().Be(768);
        file.GetProperty("role").ValueKind.Should().Be(JsonValueKind.Null, "у видео файл один — роль main (null)");
    }

    // ── Белый список моделей (мутационный сторож) ───────────────────────────────

    // Мутация: убрать проверку белого списка в ValidateVideo — заявка дойдёт до шва и
    // получит 200, тест покраснеет.
    [Fact]
    public async Task ModelVneSpiska_400DoShva()
    {
        Reset();
        var (key, _) = await IssueKeyAsync(video: true);
        using var client = KeyClient(key);

        var response = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "лес", model = "sora-2", firstFrame = new byte[] { 1 }, seconds = 5,
        }));

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var error = await response.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.InvalidRequest);
        error.GetProperty("message").GetString().Should().Contain("недоступна через шлюз");
        _factory.Video.Submitted.Should().BeEmpty("модель вне списка не занимает очередь и не доходит до шва");
    }

    // Сторож состава: capabilities и ETA строятся по тому же белому списку, что и валидация
    [Fact]
    public async Task SostavVideoModelIds_TochnoUtverzhden()
    {
        Reset();
        var (key, _) = await IssueKeyAsync(video: true);
        using var client = KeyClient(key);

        var caps = await client.GetAsync("/api/media-gw/v1/capabilities");
        caps.EnsureSuccessStatusCode();
        var capabilities = await caps.Content.ReadFromJsonAsync<JsonElement>();
        var video = capabilities.GetProperty("video");

        var expected = new[]
        {
            LocalVideoModels.MiniMaxH3, LocalVideoModels.Kandinsky6Lite, LocalVideoModels.Ltx25,
        };
        var models = video.GetProperty("models").EnumerateArray()
            .Select(m => m.GetProperty("model").GetString()).ToList();
        models.Should().BeEquivalentTo(expected, "белый список моделей видео — утверждённый состав шва");

        var etaModels = video.GetProperty("eta").EnumerateArray()
            .Select(e => e.GetProperty("model").GetString()).Distinct().ToList();
        etaModels.Should().BeEquivalentTo(expected, "таблица ETA строится по тому же белому списку");

        // У i2v-модели первый кадр обязателен; t2v-модели снимают по тексту
        var h3 = video.GetProperty("models").EnumerateArray()
            .Single(m => m.GetProperty("model").GetString() == LocalVideoModels.MiniMaxH3);
        h3.GetProperty("firstFrameRequired").GetBoolean().Should().BeTrue();
        var ltx = video.GetProperty("models").EnumerateArray()
            .Single(m => m.GetProperty("model").GetString() == LocalVideoModels.Ltx25);
        ltx.GetProperty("firstFrameRequired").GetBoolean().Should().BeFalse();
    }

    // ── AllowedKinds ключа ──────────────────────────────────────────────────────

    [Fact]
    public async Task KlyuchBezVidea_400_PosleVydachiVideoPostanovkaProhodit()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync(video: false);
        using var client = KeyClient(key);
        var body = new { prompt = "поле", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5 };

        var denied = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(body));
        denied.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var error = await denied.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("message").GetString().Should().Contain("не разрешён для ключа");
        _factory.Video.Submitted.Should().BeEmpty("отказ ключа не доходит до шва");

        // Админ разрешает видео — тот же ключ ставит задачу без рестарта
        var admin = _factory.CreateAuthenticatedClient();
        var put = await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { AllowedKinds = new[] { "image", "video" } });
        put.EnsureSuccessStatusCode();

        (await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(body)))
            .StatusCode.Should().Be(HttpStatusCode.OK);
    }

    // ── Потолки длительности и кадров ───────────────────────────────────────────

    [Fact]
    public async Task DlitelnostSverhPotolka_400()
    {
        Reset();
        var (key, _) = await IssueKeyAsync(video: true);
        using var client = KeyClient(key);

        var response = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "море", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 11,
        }));

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var error = await response.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("message").GetString().Should().Contain("от 1 до 10 секунд");
        _factory.Video.Submitted.Should().BeEmpty();
    }

    [Fact]
    public async Task PervyjKadr_i2vObyazatelen_t2vNeNuzhen()
    {
        Reset();
        var (key, _) = await IssueKeyAsync(video: true);
        using var client = KeyClient(key);

        // MiniMax H3 — i2v: без firstFrame отказ с понятным текстом
        var noFrame = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "город", model = LocalVideoModels.MiniMaxH3, seconds = 5,
        }));
        noFrame.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await noFrame.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("message").GetString()
            .Should().Contain("нужен первый кадр");
        _factory.Video.Submitted.Should().BeEmpty();

        // Kandinsky 6 Lite — t2v: без кадра принимается (съёмка по тексту)
        var t2v = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "город", model = LocalVideoModels.Kandinsky6Lite, seconds = 5,
        }));
        t2v.StatusCode.Should().Be(HttpStatusCode.OK);
        _factory.Video.Submitted.Should().ContainSingle()
            .Which.FirstFrame.Should().BeEmpty("t2v-модель снимает по тексту, первого кадра нет");
    }

    // ── Чужой id и изоляция видов медиа ─────────────────────────────────────────

    [Fact]
    public async Task ChuzhojIdIOtkazPoVidu_404()
    {
        Reset();
        var (keyA, _) = await IssueKeyAsync(video: true);
        var (keyB, _) = await IssueKeyAsync(video: true);
        using var clientA = KeyClient(keyA);
        using var clientB = KeyClient(keyB);

        var submit = await clientA.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "река", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5,
        }));
        submit.EnsureSuccessStatusCode();
        var id = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        (await clientB.GetAsync($"/api/media-gw/v1/video/jobs/{id}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "чужой id не подтверждаем — 404, не 403");
        // Отдельной ручки результата у видео нет (результат едет в GET задачи) — маршрута нет
        (await clientB.GetAsync($"/api/media-gw/v1/video/jobs/{id}/result")).StatusCode
            .Should().Be(HttpStatusCode.NotFound);

        // Задача картинки по видео-ручке — тоже 404: тикеты двух швов несовместимы
        var image = await clientA.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));
        image.EnsureSuccessStatusCode();
        var imageId = (await image.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        (await clientA.GetAsync($"/api/media-gw/v1/video/jobs/{imageId}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
        (await clientA.GetAsync($"/api/media-gw/v1/jobs/{id}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
    }

    // ── Гонка за потолок параллельных задач ─────────────────────────────────────

    // Первый POST держится в шве, пока второй не упрётся в MaxConcurrentRequests=1: гонка
    // воспроизводима, а не по удаче планировщика. Мутация: снять проверку ActiveCount в
    // SubmitVideoValidatedAsync — второй POST пройдёт и получит 200, тест покраснеет.
    [Fact]
    public async Task DvaOdnovremennyhPosta_PriPotolke1_OdinPrinyat_Odin429()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync(video: true);
        var admin = _factory.CreateAuthenticatedClient();
        var limit = await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { MaxConcurrentRequests = 1 });
        limit.EnsureSuccessStatusCode();

        using var client = KeyClient(key);
        var hold = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _factory.Video.HoldFirstSubmit = hold;
        var body = () => JsonBody(new
        {
            prompt = "река", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5,
        });

        try
        {
            var first = client.PostAsync("/api/media-gw/v1/video/jobs", body());
            await _factory.Video.FirstSubmitEntered.Task.WaitAsync(TimeSpan.FromSeconds(10));

            var second = await client.PostAsync("/api/media-gw/v1/video/jobs", body());
            second.StatusCode.Should().Be(HttpStatusCode.TooManyRequests,
                "второй одновременный POST при MaxConcurrentRequests=1 упирается в потолок ключа");
            (await second.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString()
                .Should().Be(MediaGatewayErrorCodes.Busy);

            hold.TrySetResult();
            (await first).StatusCode.Should().Be(HttpStatusCode.OK);
        }
        finally
        {
            hold.TrySetResult();
        }
    }

    // ── Общий потолок при раздельном опросе видов (R-М3) ────────────────────────

    // Потолок ключа общий для видов, но задачи обновляются по шву своего вида. POST видео
    // обязан перед счётом опросить картинки их швом: иначе неопрошенная картинка держит
    // слот и даёт ложный 429 при свободной GPU. Мутация «обновлять только свой вид» — красная.
    [Fact]
    public async Task NeoproshennyeKartinki_NeDerzhatSlotVidea_PriObshchemPotolke()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync(video: true);
        var admin = _factory.CreateAuthenticatedClient();
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { MaxConcurrentRequests = 4 })).EnsureSuccessStatusCode();

        using var client = KeyClient(key);
        for (var i = 0; i < 4; i++)
        {
            var image = await client.PostAsync("/api/media-gw/v1/jobs",
                JsonBody(new { op = "generate", prompt = "лес " + i, count = 1 }));
            image.StatusCode.Should().Be(HttpStatusCode.OK, "потолок ключа — ровно 4 задачи");
        }

        // Картинки на стенде уже завершились, но клиент их не опрашивал: реестр видит их активными
        _factory.Image.PollState = LocalImageState.Completed;
        var pollsBefore = _factory.Image.Polled.Count;

        var video = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "река", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5,
        }));

        video.StatusCode.Should().Be(HttpStatusCode.OK,
            "неопрошенные картинки не должны держать общий слот видео — 429 на свободной GPU ложный");
        _factory.Image.Polled.Count.Should().Be(pollsBefore + 4,
            "видео-постановка обновляет задачи картинок ИХ швом перед общим счётом");
    }

    // Зеркально: видео, снятое стендом, но не опрошенное клиентом, не блокирует картинку.
    [Fact]
    public async Task NeoproshennoeVideo_NeBlokiruetKartinku_PriObshchemPotolke()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync(video: true);
        var admin = _factory.CreateAuthenticatedClient();
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { MaxConcurrentRequests = 4 })).EnsureSuccessStatusCode();

        using var client = KeyClient(key);
        for (var i = 0; i < 4; i++)
        {
            var video = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
            {
                prompt = "река " + i, model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 },
                seconds = 5,
            }));
            video.StatusCode.Should().Be(HttpStatusCode.OK, "потолок ключа — ровно 4 задачи");
        }

        // Съёмка завершилась на стенде, но клиент её не опрашивал
        _factory.Video.PollState = LocalVideoState.Completed;

        var image = await client.PostAsync("/api/media-gw/v1/jobs",
            JsonBody(new { op = "generate", prompt = "лес", count = 1 }));

        image.StatusCode.Should().Be(HttpStatusCode.OK,
            "неопрошенное видео не должно держать общий слот картинки");
    }

    // ── Отмена идемпотентна ─────────────────────────────────────────────────────

    [Fact]
    public async Task OtmenaIdempotentna_PovtorDaet204()
    {
        Reset();
        var (key, _) = await IssueKeyAsync(video: true);
        using var client = KeyClient(key);

        var submit = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "озеро", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5,
        }));
        submit.EnsureSuccessStatusCode();
        var id = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        (await client.DeleteAsync($"/api/media-gw/v1/video/jobs/{id}")).StatusCode
            .Should().Be(HttpStatusCode.NoContent);
        (await client.DeleteAsync($"/api/media-gw/v1/video/jobs/{id}")).StatusCode
            .Should().Be(HttpStatusCode.NoContent, "повторная отмена — 204, а не 404");

        _factory.Video.Cancelled.Should().ContainSingle("второй DELETE не зовёт шов повторно");
    }

    // ── Потолок результата ──────────────────────────────────────────────────────

    [Fact]
    public async Task RezultatBolee64MiB_502STekstom()
    {
        Reset();
        var (key, _) = await IssueKeyAsync(video: true);
        using var client = KeyClient(key);

        var submit = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "река", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5,
        }));
        submit.EnsureSuccessStatusCode();
        var id = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        _factory.Video.PollState = LocalVideoState.Completed;
        _factory.Video.File = new LocalVideoFile(
            new byte[MediaGatewayProtocol.MaxResultBytes + 1], "video/mp4", ".mp4", HasSound: true);

        var response = await client.GetAsync($"/api/media-gw/v1/video/jobs/{id}");
        response.StatusCode.Should().Be(HttpStatusCode.BadGateway, "слишком тяжёлый ролик — отказ шлюза, не 500");
        var error = await response.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.ResultTooLarge);
        error.GetProperty("message").GetString().Should().Contain("64 МиБ");
    }

    // ── Измерение (М2б): прогон видео попадает в GPU-секунды с видом video ──────

    [Fact]
    public async Task VideoProgon_PopadaetVGpuSekundySVidomVideo()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync(video: true);
        using var client = KeyClient(key);

        var submit = await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "лес", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5,
        }));
        submit.EnsureSuccessStatusCode();

        // Шов завершил прогон: запись журнала склеивается по Origin, который выставил шлюз
        var origin = _factory.Video.Submitted.Single().Origin!;
        var now = DateTimeOffset.UtcNow;
        var record = new MediaHistoryRecord("p-измерение")
        {
            Origin = origin,
            EnqueuedAt = now.AddMinutes(-3),
            StartedAt = now.AddMinutes(-2),
            FinishedAt = now,
            RunSeconds = 42,
        };

        var usage = MediaGatewayUsageCalculator.ByInstall([record], [installId], now)[installId];

        usage.RunsLast24HoursByKind.Should().ContainKey(MediaGatewayProtocol.MediaTypeVideo);
        usage.GpuSecondsLast24HoursByKind.Should().BeEquivalentTo(
            new Dictionary<string, int> { [MediaGatewayProtocol.MediaTypeVideo] = 42 },
            "видео-прогон шлюза считается с видом video, а не image");
    }

    // ── Админка: какие виды медиа исполняет шлюз ────────────────────────────────

    [Fact]
    public async Task AdminSpisok_OtdaetServedKinds()
    {
        Reset();
        var admin = _factory.CreateAuthenticatedClient();

        var list = await admin.GetFromJsonAsync<JsonElement>("/api/admin/media-gateway/installations");

        // В этом хосте зарегистрированы швы картинок (v1) и видео (v2), звука нет:
        // servedKinds отражает фактическую доступность, а не «что собрано» (М5)
        list.GetProperty("servedKinds").EnumerateArray().Select(k => k.GetString())
            .Should().Equal(new[] { MediaGatewayProtocol.MediaTypeImage, MediaGatewayProtocol.MediaTypeVideo });
    }

    // ── Вспомогательное ─────────────────────────────────────────────────────────

    private void Reset()
    {
        _factory.Video.Reset();
        _factory.Image.Reset();
    }

    private async Task<(string Key, string Id)> IssueKeyAsync(bool video)
    {
        var admin = _factory.CreateAuthenticatedClient();
        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "m3-" + Guid.NewGuid().ToString("N")[..8] });
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        var key = body.GetProperty("key").GetString()!;
        var id = body.GetProperty("installation").GetProperty("id").GetString()!;

        if (video)
        {
            var put = await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{id}/limits",
                new { AllowedKinds = new[] { "image", "video" } });
            put.EnsureSuccessStatusCode();
        }

        return (key, id);
    }

    private HttpClient KeyClient(string key)
    {
        var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("MediaKey", key);
        return client;
    }

    private static StringContent JsonBody(object value) =>
        new(JsonSerializer.Serialize(value), Encoding.UTF8, "application/json");

    // ── Фейки швов ──────────────────────────────────────────────────────────────

    public sealed class FakeLocalVideoMedia : ILocalVideoMedia
    {
        public bool Available => true;
        public bool Configured => true;

        public string? NextTicket { get; set; }
        public LocalVideoState PollState { get; set; } = LocalVideoState.Queued;
        public int? PollQueuePosition { get; set; }
        public double? Percent { get; set; }
        public LocalVideoFile? File { get; set; }
        public bool CancelResult { get; set; } = true;

        // Первая постановка держится, пока тест не отпустит: так гонка за потолок параллельных
        // задач воспроизводима, а не по удаче планировщика
        public TaskCompletionSource? HoldFirstSubmit { get; set; }
        public TaskCompletionSource FirstSubmitEntered { get; private set; } = NewSignal();
        private int _heldOnce;

        public List<LocalVideoRequest> Submitted { get; } = [];
        public List<string> Cancelled { get; } = [];

        private static TaskCompletionSource NewSignal() =>
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Reset()
        {
            NextTicket = null;
            PollState = LocalVideoState.Queued;
            PollQueuePosition = null;
            Percent = null;
            File = null;
            CancelResult = true;
            HoldFirstSubmit = null;
            FirstSubmitEntered = NewSignal();
            _heldOnce = 0;
            Submitted.Clear();
            Cancelled.Clear();
        }

        public Task<int?> QueueLengthAsync(CancellationToken ct) => Task.FromResult<int?>(0);

        public int? EtaSeconds(LocalVideoRequest request) => 30;

        public async Task<LocalVideoSubmitted> SubmitAsync(LocalVideoRequest request, CancellationToken ct)
        {
            Submitted.Add(request);
            if (HoldFirstSubmit is { } hold && Interlocked.CompareExchange(ref _heldOnce, 1, 0) == 0)
            {
                FirstSubmitEntered.TrySetResult();
                await hold.Task.WaitAsync(ct);
            }
            var ticket = NextTicket ?? "pid-" + Guid.NewGuid().ToString("N");
            return new LocalVideoSubmitted(ticket, 1, 30, null);
        }

        public Task<LocalVideoPoll> PollAsync(string ticket, CancellationToken ct) =>
            Task.FromResult(new LocalVideoPoll(
                PollState,
                PollQueuePosition,
                PollState == LocalVideoState.Completed ? File : null,
                null,
                Percent: Percent));

        public Task<bool> CancelAsync(string ticket, CancellationToken ct)
        {
            Cancelled.Add(ticket);
            return Task.FromResult(CancelResult);
        }
    }

    // Минимальный фейк картинок: изоляция видов медиа и общий потолок очереди (R-М3).
    // PollState переключается тестом: так видно, обновляет ли чужой вид задачи картинок
    // перед проверкой общего счётчика.
    public sealed class FakeLocalImageMedia : ILocalImageMedia
    {
        public bool Available => true;
        public bool Configured => true;

        public LocalImageState PollState { get; set; } = LocalImageState.Queued;
        public List<string> Polled { get; } = [];

        public void Reset()
        {
            PollState = LocalImageState.Queued;
            Polled.Clear();
        }

        public Task<int?> QueueLengthAsync(CancellationToken ct) => Task.FromResult<int?>(0);

        public Task<IReadOnlyList<string>?> ListLorasAsync(CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<string>?>(null);

        public int? EtaSeconds(LocalImageOp op, int count, int images) => 10;

        public Task<LocalImageSubmitted> SubmitAsync(LocalImageRequest request, CancellationToken ct) =>
            Task.FromResult(new LocalImageSubmitted("pid-img-" + Guid.NewGuid().ToString("N"), 1, 10, null));

        public Task<LocalImagePoll> PollAsync(string ticket, CancellationToken ct)
        {
            Polled.Add(ticket);
            return Task.FromResult(new LocalImagePoll(PollState, null, [], null));
        }

        public Task<bool> CancelAsync(string ticket, CancellationToken ct) => Task.FromResult(true);
    }
}

/// <summary>
/// Шов видео не зарегистрирован (подсистема локальных моделей выключена): постановка видео
/// отвечает 503 с причиной, а не 500 — так же, как у картинок.
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayVideoNoSeamTests : IClassFixture<MediaGatewayVideoNoSeamTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public Hosts()
        {
            ExtraConfig["MediaGateway:Enabled"] = "true";
            // Шва видео нет: снимаем боевую регистрацию, как при отключённой подсистеме images
            ExtraServices = services => services.RemoveAll<ILocalVideoMedia>();
        }
    }

    private readonly Hosts _factory;

    public MediaGatewayVideoNoSeamTests(Hosts factory) => _factory = factory;

    [Fact]
    public async Task BezShvaVideo_PostanovkaOtvechaet503SPrichinoj()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var issued = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "m3-noseam-" + Guid.NewGuid().ToString("N")[..8] });
        issued.EnsureSuccessStatusCode();
        var issuedBody = await issued.Content.ReadFromJsonAsync<JsonElement>();
        var key = issuedBody.GetProperty("key").GetString()!;
        var id = issuedBody.GetProperty("installation").GetProperty("id").GetString()!;
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{id}/limits",
            new { AllowedKinds = new[] { "image", "video" } })).EnsureSuccessStatusCode();

        using var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("MediaKey", key);
        var response = await client.PostAsync("/api/media-gw/v1/video/jobs", new StringContent(
            JsonSerializer.Serialize(new
            {
                prompt = "река", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5,
            }), Encoding.UTF8, "application/json"));

        response.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable,
            "подсистема локальных моделей не подключена — 503 с причиной, не 500");
        (await response.Content.ReadAsStringAsync()).Should().Contain("не подключена");
    }
}
