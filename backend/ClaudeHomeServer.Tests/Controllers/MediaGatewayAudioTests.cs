using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.MediaGateway;
using ClaudeHomeServer.Services.MediaHistory;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Медиа-шлюз v2, звук (М5, ADR-044 §9): постановка/опрос/результат/отмена через шов
/// ILocalAudioMedia; операция и ключи args — белые списки MediaGatewayAudioOps, значения
/// engine — AllowedEngines (YuE2/yue2 вне шлюза, speech только qwen); биометрия (reference,
/// clips, voiceModel, voiceIndex) в контракт v2 не входит вовсе; AllowedKinds ключа отказывает
/// без типа «audio»; общий потолок параллельных задач считает звук вместе с видео. Швы —
/// фейки: тикеты ComfyUI («pid-…») наружу не утекают, id задачи — собственная нумерация шлюза.
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayAudioTests : IClassFixture<MediaGatewayAudioTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public FakeLocalAudioMedia Audio { get; } = new();
        public FakeLocalVideoMedia Video { get; } = new();

        public Hosts()
        {
            ExtraConfig["MediaGateway:Enabled"] = "true";
            ExtraServices = services =>
            {
                services.AddSingleton<ILocalAudioMedia>(Audio);
                services.AddSingleton<ILocalVideoMedia>(Video);
            };
        }
    }

    private readonly Hosts _factory;

    public MediaGatewayAudioTests(Hosts factory) => _factory = factory;

    // ── Все девять операций: постановка → опрос → результат → отмена ─────────────

    // По одной заявке на каждую операцию контракта: шов получает нужную операцию шва,
    // Origin выставляет шлюз (вид audio, операция из белого списка), результат с ролью
    // main, отмена идемпотентна. Мутация «забыть операцию в ToAudioOp» — красный.
    [Fact]
    public async Task VseDevyatOperacij_PostanovkaOprosRezultatOtmena()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync();
        using var client = KeyClient(key);

        var cases = new (string Op, LocalAudioOp Expected, object Body)[]
        {
            (MediaGatewayAudioOps.Speech, LocalAudioOp.Speech,
                new { op = MediaGatewayAudioOps.Speech,
                    args = new { text = "привет", engine = "qwen", language = "ru" } }),
            (MediaGatewayAudioOps.MusicGenerate, LocalAudioOp.MusicGenerate,
                new { op = MediaGatewayAudioOps.MusicGenerate, prompt = "lo-fi",
                    args = new { engine = "ace", duration_seconds = 10 } }),
            (MediaGatewayAudioOps.MusicEdit, LocalAudioOp.MusicEdit,
                new { op = MediaGatewayAudioOps.MusicEdit, prompt = "джаз",
                    args = new { task = "cover", engine = "ace" }, audio = new byte[] { 1, 2, 3 } }),
            (MediaGatewayAudioOps.Separate, LocalAudioOp.Separate,
                new { op = MediaGatewayAudioOps.Separate,
                    args = new { mode = "vocals", format = "mp3" }, audio = new byte[] { 4, 5 } }),
            (MediaGatewayAudioOps.Transcribe, LocalAudioOp.Transcribe,
                new { op = MediaGatewayAudioOps.Transcribe,
                    args = new { language = "ru" }, audio = new byte[] { 6 } }),
            (MediaGatewayAudioOps.Enhance, LocalAudioOp.Enhance,
                new { op = MediaGatewayAudioOps.Enhance,
                    args = new { mode = "denoise" }, audio = new byte[] { 7 } }),
            (MediaGatewayAudioOps.ToMidi, LocalAudioOp.ToMidi,
                new { op = MediaGatewayAudioOps.ToMidi, audio = new byte[] { 8 } }),
            (MediaGatewayAudioOps.Sfx, LocalAudioOp.Sfx,
                new { op = MediaGatewayAudioOps.Sfx, prompt = "дождь",
                    args = new { engine = "mmaudio", duration_seconds = 3 } }),
            (MediaGatewayAudioOps.VideoToAudio, LocalAudioOp.VideoToAudio,
                new { op = MediaGatewayAudioOps.VideoToAudio, prompt = "шум города",
                    args = new { engine = "foley-xl" }, video = new byte[] { 9, 9 } }),
        };

        foreach (var (op, expected, body) in cases)
        {
            Reset();
            var submit = await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(body));
            submit.StatusCode.Should().Be(HttpStatusCode.OK, $"операция «{op}» входит в контракт");
            var id = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

            var request = _factory.Audio.Submitted.Should().ContainSingle($"на «{op}» дошла ровно одна заявка").Subject;
            request.Op.Should().Be(expected, $"wire-строка «{op}» разбирается в операцию шва");
            request.Origin.Should().NotBeNull();
            request.Origin!.Kind.Should().Be(MediaGatewayProtocol.MediaTypeAudio);
            request.Origin.Op.Should().Be(op, "операция из белого списка едет в Origin как есть");
            request.Origin.OwnerId.Should().Be("gw:" + installId);
            request.Origin.Source.Should().Be(LocalJobOrigin.SourceMediaGateway);
            request.Origin.SourceJobId.Should().Be(id);

            var queued = await client.GetFromJsonAsync<JsonElement>($"/api/media-gw/v1/audio/jobs/{id}");
            queued.GetProperty("state").GetString().Should().Be(MediaGatewayProtocol.StateQueued);

            // Прогон завершился: результат отдаёт отдельная ручка с ролью файла
            _factory.Audio.PollState = LocalAudioState.Completed;
            _factory.Audio.Files =
                [new LocalAudioFile(LocalAudioRoles.Main, [1, 2], "audio/mpeg", ".mp3")];

            var done = await client.GetFromJsonAsync<JsonElement>($"/api/media-gw/v1/audio/jobs/{id}");
            done.GetProperty("state").GetString().Should().Be(MediaGatewayProtocol.StateCompleted);

            var result = await client.GetFromJsonAsync<JsonElement>($"/api/media-gw/v1/audio/jobs/{id}/result");
            var file = result.GetProperty("files").EnumerateArray().Should().ContainSingle().Subject;
            file.GetProperty("role").GetString().Should().Be(LocalAudioRoles.Main);
            file.GetProperty("bytes").GetBytesFromBase64().Should().Equal(1, 2);

            (await client.DeleteAsync($"/api/media-gw/v1/audio/jobs/{id}")).StatusCode
                .Should().Be(HttpStatusCode.NoContent);
            (await client.DeleteAsync($"/api/media-gw/v1/audio/jobs/{id}")).StatusCode
                .Should().Be(HttpStatusCode.NoContent, "повторная отмена — 204, а не 404");
        }
    }

    // Отмена идущей задачи зовёт шов один раз; повтор — 204 без второго вызова
    [Fact]
    public async Task OtmenaIdempotentna_PovtorNeZovetShov()
    {
        Reset();
        var (key, _) = await IssueKeyAsync();
        using var client = KeyClient(key);

        var submit = await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(new
        {
            op = MediaGatewayAudioOps.Speech,
            args = new { text = "привет" },
        }));
        submit.EnsureSuccessStatusCode();
        var id = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        (await client.DeleteAsync($"/api/media-gw/v1/audio/jobs/{id}")).StatusCode
            .Should().Be(HttpStatusCode.NoContent);
        (await client.DeleteAsync($"/api/media-gw/v1/audio/jobs/{id}")).StatusCode
            .Should().Be(HttpStatusCode.NoContent);

        _factory.Audio.Cancelled.Should().ContainSingle("второй DELETE не зовёт шов повторно");
    }

    // ── Операция и ключи args ───────────────────────────────────────────────────

    // Вне контракта v2: обучение и смена голоса, клон по образцу. Отказ до шва — 0 вызовов.
    [Fact]
    public async Task NeizvestnyeOperaciiIObrazec_400_DoShva()
    {
        Reset();
        var (key, _) = await IssueKeyAsync();
        using var client = KeyClient(key);

        foreach (var op in new[] { "voice-train", "voice-convert", "clone" })
        {
            var response = await client.PostAsync("/api/media-gw/v1/audio/jobs",
                JsonBody(new { op, audio = new byte[] { 1 } }));
            response.StatusCode.Should().Be(HttpStatusCode.BadRequest, $"операция «{op}» вне контракта v2");
            (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString()
                .Should().Be(MediaGatewayErrorCodes.InvalidRequest);
        }

        // Образец голоса (reference) — поле, которого в заявке нет вовсе
        var reference = await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(new
        {
            op = MediaGatewayAudioOps.Speech,
            args = new { text = "привет" },
            reference = new byte[] { 1, 2, 3 },
        }));
        reference.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await reference.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("message").GetString()
            .Should().Contain("не входит в контракт");
        _factory.Audio.Submitted.Should().BeEmpty("биометрия и чужие операции не доходят до шва");
    }

    // Ключ args вне белого списка СВОЕЙ операции — 400, а не молчание
    [Fact]
    public async Task KlyuchArgsVneSpiska_400_DoShva()
    {
        Reset();
        var (key, _) = await IssueKeyAsync();
        using var client = KeyClient(key);

        var response = await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(new
        {
            op = MediaGatewayAudioOps.Speech,
            args = new { text = "привет", bpm = 120 },
        }));

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("message").GetString()
            .Should().Contain("не входит в операцию");
        _factory.Audio.Submitted.Should().BeEmpty();
    }

    // NC-движок YuE2 (yue2), недостижимые без reference движки speech и master у enhance —
    // отказ с текстом до шва. Capabilities не содержит строку «yue».
    [Fact]
    public async Task DvizhkiVneSpiska_400_IKapabilitiBezYue()
    {
        Reset();
        var (key, _) = await IssueKeyAsync();
        using var client = KeyClient(key);

        var denied = new (string Op, object Body, string Text)[]
        {
            (MediaGatewayAudioOps.MusicEdit,
                new { op = MediaGatewayAudioOps.MusicEdit, prompt = "джаз",
                    args = new { task = "cover", engine = "yue2" }, audio = new byte[] { 1 } },
                "yue2"),
            (MediaGatewayAudioOps.MusicGenerate,
                new { op = MediaGatewayAudioOps.MusicGenerate, prompt = "lo-fi",
                    args = new { engine = "yue2" } },
                "yue2"),
            (MediaGatewayAudioOps.Speech,
                new { op = MediaGatewayAudioOps.Speech, args = new { text = "привет", engine = "chatterbox" } },
                "reference"),
            (MediaGatewayAudioOps.Speech,
                new { op = MediaGatewayAudioOps.Speech, args = new { text = "привет", engine = "moss" } },
                "reference"),
            (MediaGatewayAudioOps.Enhance,
                new { op = MediaGatewayAudioOps.Enhance,
                    args = new { mode = "master" }, audio = new byte[] { 1 } },
                "master"),
        };

        foreach (var (op, body, text) in denied)
        {
            var response = await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(body));
            response.StatusCode.Should().Be(HttpStatusCode.BadRequest, $"отказ для «{op}»");
            (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("message").GetString()
                .Should().Contain(text);
        }

        _factory.Audio.Submitted.Should().BeEmpty("недопустимый движок не занимает очередь и не доходит до шва");

        var caps = await client.GetAsync("/api/media-gw/v1/capabilities");
        caps.EnsureSuccessStatusCode();
        var json = await caps.Content.ReadAsStringAsync();
        json.Contains("yue", StringComparison.OrdinalIgnoreCase)
            .Should().BeFalse("YuE2 (CC BY-NC) в capabilities шлюза не значится");
    }

    // ── AllowedKinds ключа ──────────────────────────────────────────────────────

    [Fact]
    public async Task KlyuchBezZvuka_400_PosleVydachiAudioPostanovkaProhodit()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync(audio: false);
        using var client = KeyClient(key);
        var body = new { op = MediaGatewayAudioOps.Speech, args = new { text = "привет" } };

        var denied = await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(body));
        denied.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await denied.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("message").GetString()
            .Should().Contain("не разрешён для ключа");
        _factory.Audio.Submitted.Should().BeEmpty("отказ ключа не доходит до шва");

        // Админ разрешает звук — тот же ключ ставит задачу без рестарта
        var admin = _factory.CreateAuthenticatedClient();
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { AllowedKinds = new[] { "image", "audio" } })).EnsureSuccessStatusCode();

        (await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(body)))
            .StatusCode.Should().Be(HttpStatusCode.OK);
    }

    // ── Результат: роли файлов, чужая задача, потолок ───────────────────────────

    // Стемы едут с ролями шва («stem:»), чужой id — 404, до готовности — 409
    [Fact]
    public async Task RezultatStejmy_RoliKakUShva_ChuzhojId404()
    {
        Reset();
        var (keyA, _) = await IssueKeyAsync();
        var (keyB, _) = await IssueKeyAsync();
        using var clientA = KeyClient(keyA);
        using var clientB = KeyClient(keyB);

        var submit = await clientA.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(new
        {
            op = MediaGatewayAudioOps.Separate,
            args = new { mode = "vocals", format = "mp3" },
            audio = new byte[] { 1, 2, 3 },
        }));
        submit.EnsureSuccessStatusCode();
        var id = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Ещё не готово — 409 busy, а не пустой результат
        (await clientA.GetAsync($"/api/media-gw/v1/audio/jobs/{id}/result")).StatusCode
            .Should().Be(HttpStatusCode.Conflict);

        _factory.Audio.PollState = LocalAudioState.Completed;
        _factory.Audio.Files =
        [
            new LocalAudioFile(LocalAudioRoles.Stem("vocals"), [1], "audio/mpeg", ".mp3"),
            new LocalAudioFile(LocalAudioRoles.Stem("no_vocals"), [2], "audio/mpeg", ".mp3"),
        ];

        var result = await clientA.GetFromJsonAsync<JsonElement>($"/api/media-gw/v1/audio/jobs/{id}/result");
        var roles = result.GetProperty("files").EnumerateArray()
            .Select(f => f.GetProperty("role").GetString()).ToList();
        roles.Should().Equal(
            new[] { LocalAudioRoles.Stem("vocals"), LocalAudioRoles.Stem("no_vocals") },
            "роли файлов звука едут ровно как у шва (префикс «stem:»)");
        result.GetProperty("files").GetArrayLength().Should().Be(2);

        (await clientB.GetAsync($"/api/media-gw/v1/audio/jobs/{id}/result")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "чужой id не подтверждаем — 404, не 403");
        (await clientB.GetAsync($"/api/media-gw/v1/audio/jobs/{id}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
        (await clientB.DeleteAsync($"/api/media-gw/v1/audio/jobs/{id}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task RezultatBolee64MiB_502STekstom()
    {
        Reset();
        var (key, _) = await IssueKeyAsync();
        using var client = KeyClient(key);

        var submit = await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(new
        {
            op = MediaGatewayAudioOps.Separate,
            args = new { mode = "vocals" },
            audio = new byte[] { 1 },
        }));
        submit.EnsureSuccessStatusCode();
        var id = (await submit.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Потолок считается по сумме файлов, а не по каждому: два стема по половине лимита
        // плюс байт вместе перебирают 64 МиБ, хотя каждый по отдельности проходит.
        // Мутация Sum → Max оставит тест зелёным на одном файле и покраснеет здесь.
        var half = MediaGatewayProtocol.MaxResultBytes / 2 + 1;
        _factory.Audio.PollState = LocalAudioState.Completed;
        _factory.Audio.Files =
        [
            new LocalAudioFile(LocalAudioRoles.Stem("vocals"), new byte[half], "audio/mpeg", ".mp3"),
            new LocalAudioFile(LocalAudioRoles.Stem("no_vocals"), new byte[half], "audio/mpeg", ".mp3"),
        ];

        var response = await client.GetAsync($"/api/media-gw/v1/audio/jobs/{id}/result");
        response.StatusCode.Should().Be(HttpStatusCode.BadGateway, "слишком тяжёлый результат — отказ шлюза, не 500");
        var error = await response.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.ResultTooLarge);
        error.GetProperty("message").GetString().Should().Contain("64 МиБ");
    }

    [Fact]
    public async Task TelBolshePotolka_413()
    {
        Reset();
        var (key, _) = await IssueKeyAsync();
        using var client = KeyClient(key);

        // На один байт больше MaxRequestBytes: отказ до разбора тела
        using var content = new ByteArrayContent(new byte[MediaGatewayProtocol.MaxRequestBytes + 1]);
        content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        var response = await client.PostAsync("/api/media-gw/v1/audio/jobs", content);

        response.StatusCode.Should().Be(HttpStatusCode.RequestEntityTooLarge);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString()
            .Should().Be(MediaGatewayErrorCodes.BodyTooLarge);
    }

    // ── Общий потолок параллельных задач: звук вместе с видео ───────────────────

    // Первый видеопост держится в шве, пока звук не упрётся в MaxConcurrentRequests=1.
    // Мутация «звук мимо счётчика параллельных» (снять ActiveCount в SubmitAudioValidatedAsync)
    // — второй POST пройдёт и получит 200, тест покраснеет.
    [Fact]
    public async Task IduscheeVideo_IPostanovkaZvuka_PriPotolke1_429()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync(video: true);
        var admin = _factory.CreateAuthenticatedClient();
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { MaxConcurrentRequests = 1 })).EnsureSuccessStatusCode();

        using var client = KeyClient(key);
        var hold = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _factory.Video.HoldFirstSubmit = hold;
        var audioBody = new { op = MediaGatewayAudioOps.Speech, args = new { text = "привет" } };

        try
        {
            var first = client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
            {
                prompt = "река", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5,
            }));
            await _factory.Video.FirstSubmitEntered.Task.WaitAsync(TimeSpan.FromSeconds(10));

            var audio = await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(audioBody));
            audio.StatusCode.Should().Be(HttpStatusCode.TooManyRequests,
                "идущее видео держит общий слот ключа — звук упирается в MaxConcurrentRequests");
            (await audio.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString()
                .Should().Be(MediaGatewayErrorCodes.Busy);
            _factory.Audio.Submitted.Should().BeEmpty("отказ по потолку не доходит до шва");

            hold.TrySetResult();
            (await first).StatusCode.Should().Be(HttpStatusCode.OK);
        }
        finally
        {
            hold.TrySetResult();
        }
    }

    // Потолок общий, но задачи опрашиваются швом СВОЕГО вида: завершённая, но неопрошенная
    // аудио-задача не держит слот, а постановка звука обновляет видео перед общим счётом.
    [Fact]
    public async Task NeoproshennyeZadachi_NeDerzhatSlot_PriObshchemPotolke()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync(video: true);
        var admin = _factory.CreateAuthenticatedClient();
        (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{installId}/limits",
            new { MaxConcurrentRequests = 1 })).EnsureSuccessStatusCode();
        using var client = KeyClient(key);

        // Звук завершился на стенде, но клиент его не опрашивал: следующий звук должен пройти
        (await client.PostAsync("/api/media-gw/v1/audio/jobs",
            JsonBody(new { op = MediaGatewayAudioOps.Speech, args = new { text = "раз" } })))
            .EnsureSuccessStatusCode();
        _factory.Audio.PollState = LocalAudioState.Completed;

        var second = await client.PostAsync("/api/media-gw/v1/audio/jobs",
            JsonBody(new { op = MediaGatewayAudioOps.Speech, args = new { text = "два" } }));
        second.StatusCode.Should().Be(HttpStatusCode.OK,
            "неопрошенная завершённая аудио-задача не держит общий слот");
        _factory.Audio.Polled.Should().NotBeEmpty("постановка звука обновляет свои активные задачи швом звука");

        // Видео завершилось на стенде, но клиент его не опрашивал: звук всё равно проходит
        ResetVideo();
        _factory.Audio.PollState = LocalAudioState.Completed;
        (await client.PostAsync("/api/media-gw/v1/video/jobs", JsonBody(new
        {
            prompt = "лес", model = LocalVideoModels.MiniMaxH3, firstFrame = new byte[] { 1 }, seconds = 5,
        }))).EnsureSuccessStatusCode();
        _factory.Video.PollState = LocalVideoState.Completed;

        (await client.PostAsync("/api/media-gw/v1/audio/jobs",
            JsonBody(new { op = MediaGatewayAudioOps.Speech, args = new { text = "три" } })))
            .StatusCode.Should().Be(HttpStatusCode.OK,
                "постановка звука обновляет видео ЕГО швом перед общим счётом");
        _factory.Video.Polled.Should().NotBeEmpty("неопрошенное видео не должно держать слот звука");
    }

    // ── Измерение (М2б): прогон звука попадает в GPU-секунды с видом audio ──────

    [Fact]
    public async Task ZvukProgon_PopadaetVGpuSekundySVidomAudio()
    {
        Reset();
        var (key, installId) = await IssueKeyAsync();
        using var client = KeyClient(key);

        (await client.PostAsync("/api/media-gw/v1/audio/jobs", JsonBody(new
        {
            op = MediaGatewayAudioOps.Speech,
            args = new { text = "привет" },
        }))).EnsureSuccessStatusCode();

        // Шов завершил прогон: запись журнала склеивается по Origin, который выставил шлюз
        var origin = _factory.Audio.Submitted.Single().Origin!;
        var now = DateTimeOffset.UtcNow;
        var record = new MediaHistoryRecord("p-audio-измерение")
        {
            Origin = origin,
            EnqueuedAt = now.AddMinutes(-3),
            StartedAt = now.AddMinutes(-2),
            FinishedAt = now,
            RunSeconds = 42,
        };

        var usage = MediaGatewayUsageCalculator.ByInstall([record], [installId], now)[installId];

        usage.RunsLast24HoursByKind.Should().ContainKey(MediaGatewayProtocol.MediaTypeAudio);
        usage.GpuSecondsLast24HoursByKind.Should().BeEquivalentTo(
            new Dictionary<string, int> { [MediaGatewayProtocol.MediaTypeAudio] = 42 },
            "звуковой прогон шлюза считается с видом audio, а не image или video");
    }

    // ── Админка: фактическая доступность швов ───────────────────────────────────

    [Fact]
    public async Task AdminSpisok_OtdaetVseTriVidaPriZhivyhShvah()
    {
        var admin = _factory.CreateAuthenticatedClient();

        var list = await admin.GetFromJsonAsync<JsonElement>("/api/admin/media-gateway/installations");

        // В этом хосте зарегистрированы швы картинок, видео и звука: servedKinds отражает
        // фактическую доступность, а не «что собрано» (М5; замечание ревью М3)
        list.GetProperty("servedKinds").EnumerateArray().Select(k => k.GetString())
            .Should().Equal(new[]
            {
                MediaGatewayProtocol.MediaTypeImage,
                MediaGatewayProtocol.MediaTypeVideo,
                MediaGatewayProtocol.MediaTypeAudio,
            });
    }

    // ── Вспомогательное ─────────────────────────────────────────────────────────

    private void Reset()
    {
        _factory.Audio.Reset();
        ResetVideo();
    }

    private void ResetVideo() => _factory.Video.Reset();

    // Ключ с высоким лимитом частоты: длинный прогон девяти операций не должен упираться
    // в окно rate-limit, у каждого теста своя инсталляция (свой слот параллельных задач)
    private async Task<(string Key, string Id)> IssueKeyAsync(bool audio = true, bool video = false)
    {
        var admin = _factory.CreateAuthenticatedClient();
        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "m5-" + Guid.NewGuid().ToString("N")[..8], MaxRequestsPerMinute = 1000 });
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        var key = body.GetProperty("key").GetString()!;
        var id = body.GetProperty("installation").GetProperty("id").GetString()!;

        var kinds = new List<string> { "image" };
        if (video) kinds.Add("video");
        if (audio) kinds.Add("audio");
        if (kinds.Count > 1)
        {
            (await admin.PutAsJsonAsync($"/api/admin/media-gateway/installations/{id}/limits",
                new { AllowedKinds = kinds.ToArray() })).EnsureSuccessStatusCode();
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

    public sealed class FakeLocalAudioMedia : ILocalAudioMedia
    {
        public bool Available => true;
        public bool Configured => true;

        public LocalAudioState PollState { get; set; } = LocalAudioState.Queued;
        public int? PollQueuePosition { get; set; }
        public IReadOnlyList<LocalAudioFile> Files { get; set; } = [];
        public string? Error { get; set; }
        public bool CancelResult { get; set; } = true;

        public List<LocalAudioRequest> Submitted { get; } = [];
        public List<string> Polled { get; } = [];
        public List<string> Cancelled { get; } = [];

        public void Reset()
        {
            PollState = LocalAudioState.Queued;
            PollQueuePosition = null;
            Files = [];
            Error = null;
            CancelResult = true;
            Submitted.Clear();
            Polled.Clear();
            Cancelled.Clear();
        }

        public Task<int?> QueueLengthAsync(CancellationToken ct) => Task.FromResult<int?>(0);

        public int? EtaSeconds(LocalAudioRequest request) => 15;

        public Task<LocalAudioSubmitted> SubmitAsync(LocalAudioRequest request, CancellationToken ct)
        {
            Submitted.Add(request);
            return Task.FromResult(new LocalAudioSubmitted(
                "pid-audio-" + Guid.NewGuid().ToString("N"), 1, 15, null));
        }

        public Task<LocalAudioPoll> PollAsync(string ticket, CancellationToken ct)
        {
            Polled.Add(ticket);
            var files = PollState == LocalAudioState.Completed ? Files : [];
            return Task.FromResult(new LocalAudioPoll(PollState, PollQueuePosition, files, Error));
        }

        public Task<bool> CancelAsync(string ticket, CancellationToken ct)
        {
            Cancelled.Add(ticket);
            return Task.FromResult(CancelResult);
        }
    }

    // Минимальный фейк видео: общий потолок очереди ключа (идущее видео держит слот звука)
    // и обновление задач чужого вида перед счётом.
    public sealed class FakeLocalVideoMedia : ILocalVideoMedia
    {
        public bool Available => true;
        public bool Configured => true;

        public LocalVideoState PollState { get; set; } = LocalVideoState.Queued;
        public LocalVideoFile? File { get; set; }
        public bool CancelResult { get; set; } = true;

        // Первая постановка держится, пока тест не отпустит: гонка за общий потолок
        // воспроизводима, а не по удаче планировщика
        public TaskCompletionSource? HoldFirstSubmit { get; set; }
        public TaskCompletionSource FirstSubmitEntered { get; private set; } = NewSignal();
        private int _heldOnce;

        public List<LocalVideoRequest> Submitted { get; } = [];
        public List<string> Polled { get; } = [];
        public List<string> Cancelled { get; } = [];

        private static TaskCompletionSource NewSignal() =>
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Reset()
        {
            PollState = LocalVideoState.Queued;
            File = null;
            CancelResult = true;
            HoldFirstSubmit = null;
            FirstSubmitEntered = NewSignal();
            _heldOnce = 0;
            Submitted.Clear();
            Polled.Clear();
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
            return new LocalVideoSubmitted("pid-video-" + Guid.NewGuid().ToString("N"), 1, 30, null);
        }

        public Task<LocalVideoPoll> PollAsync(string ticket, CancellationToken ct)
        {
            Polled.Add(ticket);
            var file = PollState == LocalVideoState.Completed ? File : null;
            return Task.FromResult(new LocalVideoPoll(PollState, null, file, null));
        }

        public Task<bool> CancelAsync(string ticket, CancellationToken ct)
        {
            Cancelled.Add(ticket);
            return Task.FromResult(CancelResult);
        }
    }
}
