using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.VideoEditor;
using ClaudeHomeServer.Services.VideoEditor.Engines;
using FluentAssertions;
using Moq;
using Xunit;

namespace ClaudeHomeServer.VideoEditor.Tests.Engines;

public class LocalVideoEngineTests
{
    private static readonly Project ServerProject = new() { Id = "p-server", RootPath = "/srv/p" };
    private static readonly Project DeviceProject = new() { Id = "p-device", RootPath = "C:/p", DeviceId = "dev-1" };

    private static VideoRequest Scene(VideoEditScope scope) =>
        new(LocalVideoEngine.MiniMaxH3, scope, "Идёт снег", new VideoFrameBytes([1, 2, 3], "image/png"),
            new VideoFrameBytes([4, 5], "image/png"), 5, "16:9", Sound: true, Seed: 42);

    private static VideoModelInfo H3(LocalVideoEngine engine) => engine.Models.Single(m => m.Id == LocalVideoEngine.MiniMaxH3);

    private static readonly LocalVideoFile Clip = new([9, 9], "video/mp4", ".mp4", HasSound: true);

    // Синхронный приёмник прогресса: Progress<T> шлёт события через пул и теряет порядок
    private sealed class Recorder : IProgress<VideoProgress>
    {
        public List<VideoProgress> Events { get; } = [];
        public void Report(VideoProgress value) => Events.Add(value);
    }

    // Strict-мок без настроек: любое обращение к шву роняет тест
    private static Mock<ILocalVideoMedia> Untouchable() => new(MockBehavior.Strict);

    private static LocalVideoEngine Fast(ILocalVideoMedia media) => new(media) { PollInterval = TimeSpan.FromMilliseconds(1) };

    public static TheoryData<string> RefusedScopes => new() { "device" };

    // Личная область пускает: результат уходит байтами в версию нити, проект не нужен (ADR-022)
    public static TheoryData<string> AdmittedPersonalScopes => new() { "personal", "personal-with-project" };

    private static VideoEditScope ScopeOf(string kind) => kind switch
    {
        "personal" => new VideoEditScope(VideoEditScope.Personal, null),
        // Ключ личной области с подставленным проектом — гейт смотрит на область, а не на наличие Project
        "personal-with-project" => new VideoEditScope(VideoEditScope.Personal, ServerProject),
        "device" => VideoEditScope.Of(DeviceProject),
        _ => throw new ArgumentOutOfRangeException(nameof(kind)),
    };

    [Theory]
    [MemberData(nameof(RefusedScopes))]
    public async Task Run_RefusedScope_RejectsWithoutTouchingSeam(string kind)
    {
        var media = Untouchable();
        var engine = new LocalVideoEngine(media.Object);

        var result = await engine.RunAsync(Scene(ScopeOf(kind)), new Recorder(), CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Rejected);
        result.Error.Should().Be(LocalVideoEngine.DeviceProjectReason);
        result.Charged.Should().BeFalse();
        media.Invocations.Should().BeEmpty();
    }

    [Theory]
    [MemberData(nameof(RefusedScopes))]
    public async Task Estimate_RefusedScope_ThrowsWithoutTouchingSeam(string kind)
    {
        var media = Untouchable();
        // Каталог спрашивает шов об установке необязательных моделей (pi-H3) — это подготовка теста, не оценка
        media.Setup(m => m.Installed(It.IsAny<string>())).Returns(false);
        var engine = new LocalVideoEngine(media.Object);
        var h3 = H3(engine);
        media.Invocations.Clear();

        var act = () => engine.EstimateAsync(h3, Scene(ScopeOf(kind)), CancellationToken.None);

        await act.Should().ThrowAsync<VideoEngineUnavailableException>();
        engine.ExpectedSeconds(h3, Scene(ScopeOf(kind))).Should().BeNull();
        media.Invocations.Should().BeEmpty();
    }

    [Fact]
    public void ScopeRefusal_ServerProject_Admits()
    {
        var engine = new LocalVideoEngine(Untouchable().Object);

        engine.ScopeRefusal(VideoEditScope.Of(ServerProject)).Should().BeNull();
        engine.ScopeRefusal(VideoEditScope.Of(DeviceProject)).Should().Be(LocalVideoEngine.DeviceProjectReason);
        engine.ScopeRefusal(new VideoEditScope(VideoEditScope.Personal, null)).Should().BeNull("личная область пускает локальное видео");
        // «Личное» с папкой (ADR-040): ключ personal, Project есть — движок по-прежнему пускает
        engine.ScopeRefusal(new VideoEditScope(VideoEditScope.Personal, ServerProject)).Should().BeNull("личная область с папкой пускает локальное видео");
    }

    [Theory]
    [MemberData(nameof(AdmittedPersonalScopes))]
    public async Task Estimate_PersonalScope_GoesToSeamAndIsFree(string kind)
    {
        var media = new Mock<ILocalVideoMedia>();
        media.SetupGet(m => m.Available).Returns(true);
        media.Setup(m => m.QueueLengthAsync(It.IsAny<CancellationToken>())).ReturnsAsync(1);
        var engine = new LocalVideoEngine(media.Object);

        var estimate = await engine.EstimateAsync(H3(engine), Scene(ScopeOf(kind)), CancellationToken.None);

        estimate.Amount.Should().Be(0);
        estimate.QueueLength.Should().Be(1);
        media.Verify(m => m.QueueLengthAsync(It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public void Identity_FreeLocalProviderWithH3Caps()
    {
        var engine = new LocalVideoEngine(null);

        engine.Key.Should().Be("local");
        engine.Label.Should().Be("Локальные модели");
        engine.PriceUnit.Should().Be(VideoPriceUnits.Free);
        var caps = H3(engine).Caps;
        caps.Durations.Should().Equal(Enumerable.Range(1, LocalVideoEngine.MaxSeconds));
        caps.Aspects.Should().Equal("16:9", "9:16");
        caps.Sound.Should().BeTrue();
        caps.LastFrame.Should().BeTrue();
        caps.PriceUnit.Should().Be(VideoPriceUnits.Free);
        engine.ParamNames(H3(engine)).Should().BeEquivalentTo(["fast"], "size теперь задаёт формат");
        caps.Format!.Tiers.Select(t => (t.Tier, t.Label, t.WireValue, t.PostStep)).Should().Equal(
            (FormatTier.Standard, "480p", "half", null),
            (FormatTier.High, "768p", "full", null),
            (FormatTier.Max, "1440p", "full", FormatPostSteps.Upscale));
        caps.Format.Tiers[2].Sizes["9:16"].Should().Be(new FormatSize(1440, 2528), "у портрета стороны меняются местами");
    }

    [Fact]
    public async Task NoSeam_DisabledAndNotRegistered_WithoutException()
    {
        var engine = new LocalVideoEngine(null);

        engine.Enabled.Should().BeFalse();
        engine.Registered.Should().BeFalse();
        var result = await engine.RunAsync(Scene(VideoEditScope.Of(ServerProject)), new Recorder(), CancellationToken.None);
        result.Outcome.Should().Be(VideoOutcome.Unavailable);
        (await engine.CancelRemoteAsync("t", CancellationToken.None)).Should().BeFalse();
    }

    [Fact]
    public void SeamDown_RegisteredButDisabled()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.SetupGet(m => m.Configured).Returns(true);
        media.SetupGet(m => m.Available).Returns(false);

        var engine = new LocalVideoEngine(media.Object);

        engine.Enabled.Should().BeFalse();
        engine.Registered.Should().BeTrue();
    }

    [Fact]
    public async Task Run_Success_AcceptedRightAfterSubmitThenClip()
    {
        var media = new Mock<ILocalVideoMedia>();
        LocalVideoRequest? sent = null;
        var recorder = new Recorder();
        media.Setup(m => m.SubmitAsync(It.IsAny<LocalVideoRequest>(), It.IsAny<CancellationToken>()))
            .Callback<LocalVideoRequest, CancellationToken>((r, _) => sent = r)
            .ReturnsAsync(new LocalVideoSubmitted("t-1", 1, 333, null));
        var polls = 0;
        media.Setup(m => m.PollAsync("t-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(() =>
            {
                // В момент первого опроса принятие уже должно быть доложено
                if (polls++ == 0) recorder.Events.Should().ContainSingle(e => e.Accepted);
                return polls switch
                {
                    1 => new LocalVideoPoll(LocalVideoState.Queued, 1, null, null),
                    2 => new LocalVideoPoll(LocalVideoState.Running, 0, null, null),
                    _ => new LocalVideoPoll(LocalVideoState.Completed, null, Clip, null),
                };
            });
        var engine = Fast(media.Object);

        // Размер съёмки задаёт ступень формата (half | full), а не частный параметр size
        var request = Scene(VideoEditScope.Of(ServerProject)) with
        {
            Format = new ResolvedFormat(FormatModes.Aspect, "16:9", FormatTier.Standard, 864, 480, "half", null, false, false, null),
            Params = new JsonObject { ["fast"] = false },
        };
        var result = await engine.RunAsync(request, recorder, CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Ok);
        result.File!.Bytes.Should().Equal(9, 9);
        result.File.Extension.Should().Be(".mp4");
        result.File.HasSound.Should().BeTrue();
        result.ActualCost.Should().Be(new VideoCost(0, VideoPriceUnits.Free));
        result.Charged.Should().BeFalse();
        result.RemoteId.Should().Be("t-1");

        var accepted = recorder.Events[0];
        accepted.Accepted.Should().BeTrue();
        accepted.RemoteId.Should().Be("t-1");
        accepted.Stage.Should().Be(VideoStage.Queued);
        accepted.EtaSeconds.Should().Be(333);
        recorder.Events.Select(e => e.Stage).Should().Contain(VideoStage.Running).And.EndWith(VideoStage.Downloading);

        sent!.Prompt.Should().Be("Идёт снег");
        sent.FirstFrame.Should().Equal(1, 2, 3);
        sent.LastFrame.Should().Equal(4, 5);
        sent.Seconds.Should().Be(5);
        sent.Size.Should().Be("half");
        sent.Fast.Should().BeFalse();
        sent.Seed.Should().Be(42);
    }

    [Fact]
    public async Task Run_Busy_UnavailableWithoutAccept()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.Setup(m => m.SubmitAsync(It.IsAny<LocalVideoRequest>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(LocalVideoSubmitted.Fail("Очередь локальной видеокарты занята (4 задач).", busy: true));
        var recorder = new Recorder();

        var result = await Fast(media.Object).RunAsync(Scene(VideoEditScope.Of(ServerProject)), recorder, CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Unavailable);
        result.Error.Should().Contain("занята");
        result.Charged.Should().BeFalse();
        recorder.Events.Should().BeEmpty("задача не принята — трата не пишется");
        media.Verify(m => m.PollAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task Run_SubmitRefusedNotBusy_Failed()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.Setup(m => m.SubmitAsync(It.IsAny<LocalVideoRequest>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(LocalVideoSubmitted.Fail("Файл «первый кадр» — не картинка."));

        var result = await Fast(media.Object).RunAsync(Scene(VideoEditScope.Of(ServerProject)), new Recorder(), CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Failed);
        result.Error.Should().Contain("не картинка");
    }

    [Fact]
    public async Task Run_RunningPoll_PercentFromComfyProgress_NoDataStaysEmpty()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.Setup(m => m.SubmitAsync(It.IsAny<LocalVideoRequest>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new LocalVideoSubmitted("t-p", 0, 100, null));
        media.SetupSequence(m => m.PollAsync("t-p", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new LocalVideoPoll(LocalVideoState.Running, 0, null, null))
            .ReturnsAsync(new LocalVideoPoll(LocalVideoState.Running, 0, null, null, Percent: 0.375))
            .ReturnsAsync(new LocalVideoPoll(LocalVideoState.Running, 0, null, null, Percent: 0.75))
            .ReturnsAsync(new LocalVideoPoll(LocalVideoState.Completed, null, Clip, null));
        var recorder = new Recorder();

        var result = await Fast(media.Object).RunAsync(Scene(VideoEditScope.Of(ServerProject)), recorder, CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Ok);
        recorder.Events.Where(e => e.Stage == VideoStage.Running).Select(e => e.Percent)
            .Should().Equal(null, 0.38, 0.75);
    }

    [Fact]
    public async Task Run_PollFailed_FailedWithReason()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.Setup(m => m.SubmitAsync(It.IsAny<LocalVideoRequest>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new LocalVideoSubmitted("t-2", 0, null, null));
        media.SetupSequence(m => m.PollAsync("t-2", It.IsAny<CancellationToken>()))
            // Временный сбой опроса задачу не валит
            .ReturnsAsync(new LocalVideoPoll(LocalVideoState.Running, null, null, null, "ComfyUI не ответил"))
            .ReturnsAsync(new LocalVideoPoll(LocalVideoState.Failed, null, null, "CUDA out of memory"));

        var result = await Fast(media.Object).RunAsync(Scene(VideoEditScope.Of(ServerProject)), new Recorder(), CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Failed);
        result.Error.Should().Contain("CUDA out of memory");
        result.RemoteId.Should().Be("t-2");
        media.Verify(m => m.CancelAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task Run_CancelledOutside_CancelsTicketAndThrows()
    {
        var media = new Mock<ILocalVideoMedia>();
        using var cts = new CancellationTokenSource();
        media.Setup(m => m.SubmitAsync(It.IsAny<LocalVideoRequest>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new LocalVideoSubmitted("t-3", 0, null, null));
        media.Setup(m => m.PollAsync("t-3", It.IsAny<CancellationToken>()))
            .ReturnsAsync(() =>
            {
                cts.Cancel();
                return new LocalVideoPoll(LocalVideoState.Running, 0, null, null);
            });
        media.Setup(m => m.CancelAsync("t-3", It.IsAny<CancellationToken>())).ReturnsAsync(true);

        var act = () => Fast(media.Object).RunAsync(Scene(VideoEditScope.Of(ServerProject)), new Recorder(), cts.Token);

        await act.Should().ThrowAsync<OperationCanceledException>();
        media.Verify(m => m.CancelAsync("t-3", It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task Run_Ceiling_FailedAndCancelsTicket()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.Setup(m => m.SubmitAsync(It.IsAny<LocalVideoRequest>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new LocalVideoSubmitted("t-4", 3, null, null));
        media.Setup(m => m.PollAsync("t-4", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new LocalVideoPoll(LocalVideoState.Queued, 3, null, null));
        media.Setup(m => m.CancelAsync("t-4", It.IsAny<CancellationToken>())).ReturnsAsync(true);
        var engine = Fast(media.Object);
        engine.Ceiling = TimeSpan.FromMilliseconds(50);

        var result = await engine.RunAsync(Scene(VideoEditScope.Of(ServerProject)), new Recorder(), CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Failed);
        result.Error.Should().Contain("не успела");
        media.Verify(m => m.CancelAsync("t-4", It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task Run_NoFirstFrame_RejectedBeforeSeam()
    {
        var media = Untouchable();

        var result = await new LocalVideoEngine(media.Object).RunAsync(
            Scene(VideoEditScope.Of(ServerProject)) with { FrameA = null }, new Recorder(), CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Rejected);
        media.Invocations.Should().BeEmpty();
    }

    [Fact]
    public async Task CancelRemote_GoesToSeam()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.Setup(m => m.CancelAsync("t-9", It.IsAny<CancellationToken>())).ReturnsAsync(true);

        (await new LocalVideoEngine(media.Object).CancelRemoteAsync("t-9", CancellationToken.None)).Should().BeTrue();
    }

    [Fact]
    public async Task Estimate_ServerProject_FreeWithQueueAndEtaFromSeam()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.SetupGet(m => m.Available).Returns(true);
        media.Setup(m => m.QueueLengthAsync(It.IsAny<CancellationToken>())).ReturnsAsync(2);
        media.Setup(m => m.EtaSeconds(It.Is<LocalVideoRequest>(r => r.Seconds == 5))).Returns(333);
        var engine = new LocalVideoEngine(media.Object);

        var estimate = await engine.EstimateAsync(H3(engine), Scene(VideoEditScope.Of(ServerProject)), CancellationToken.None);

        estimate.Amount.Should().Be(0);
        estimate.Unit.Should().Be(VideoPriceUnits.Free);
        estimate.Approx.Should().BeFalse();
        estimate.Source.Should().Be(VideoEstimateSources.Provider);
        estimate.EtaSeconds.Should().Be(333);
        estimate.QueueLength.Should().Be(2);
        engine.ExpectedSeconds(H3(engine), Scene(VideoEditScope.Of(ServerProject))).Should().Be(333);
    }

    [Fact]
    public async Task Estimate_ComfyDown_ThrowsUnavailable()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.SetupGet(m => m.Available).Returns(true);
        media.Setup(m => m.QueueLengthAsync(It.IsAny<CancellationToken>())).ReturnsAsync((int?)null);
        var engine = new LocalVideoEngine(media.Object);

        var act = () => engine.EstimateAsync(H3(engine), Scene(VideoEditScope.Of(ServerProject)), CancellationToken.None);

        await act.Should().ThrowAsync<VideoEngineUnavailableException>().WithMessage("*не отвечает*");
    }

    // Шаг 30: метка происхождения прогона (владелец, чат, вид=видео, операция, тяжёлый ли) заполняется
    // при постановке, когда запрос несёт владельца; без владельца (тесты драйвера напрямую) — null
    [Fact]
    public void Compose_WithOwner_FillsOriginLabel()
    {
        var request = Scene(VideoEditScope.Of(ServerProject)) with
        {
            OwnerId = "user-a", SessionId = "chat-1", Heavy = true,
        };

        var composed = LocalVideoEngine.Compose(request)!;

        composed.Run!.Origin.Should().Be(new LocalJobOrigin("user-a", "chat-1", "video", "видео", true,
            ProjectId: null, Source: LocalJobOrigin.SourceVideoEditor, SourceJobId: null));
    }

    [Fact]
    public void Compose_WithoutOwner_OriginNull()
    {
        var composed = LocalVideoEngine.Compose(Scene(VideoEditScope.Of(ServerProject)))!;

        composed.Run!.Origin.Should().BeNull("без владельца — метка не заполняется");
    }

    // Шаг 30: «Макс» (PostStep=upscale) — операция «видео 1440p», размер не пересчитываем
    [Fact]
    public void Compose_WithOwner_MaxTier_FillsOriginWith1440p()
    {
        var request = Scene(VideoEditScope.Of(ServerProject)) with
        {
            OwnerId = "user-a", SessionId = "chat-1", Heavy = true,
            Format = new ResolvedFormat(FormatModes.Aspect, "16:9", FormatTier.Max, 1440, 2528, "full", FormatPostSteps.Upscale, false, false, null),
        };

        var composed = LocalVideoEngine.Compose(request)!;

        composed.Run!.Origin.Should().Be(new LocalJobOrigin("user-a", "chat-1", "video", "видео 1440p", true,
            ProjectId: null, Source: LocalJobOrigin.SourceVideoEditor, SourceJobId: null));
    }

    // Шаг 30: живой снимок очереди GPU из опроса прокидывается в отчёт прогресса (не в статус/трату)
    [Fact]
    public async Task Run_RunningPoll_PropagatesGpuToProgressReport()
    {
        var gpu = new LocalGpuQueueInfo(Ahead: 1, StartInSeconds: 30, Steps: null, Percent: 40,
            PercentExact: false, RemainingSeconds: 20, Busy: null, DownSince: null);
        var media = new Mock<ILocalVideoMedia>();
        media.Setup(m => m.SubmitAsync(It.IsAny<LocalVideoRequest>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new LocalVideoSubmitted("t-1", 0, 30, null));
        // Первый опрос — Running с Gpu: срабатывает отчёт с Gpu; второй — Completed
        var polls = new Queue<LocalVideoPoll>(new[]
        {
            new LocalVideoPoll(LocalVideoState.Running, 0, null, null, Gpu: gpu),
            new LocalVideoPoll(LocalVideoState.Completed, null, Clip, null),
        });
        media.Setup(m => m.PollAsync("t-1", It.IsAny<CancellationToken>()))
            .Returns((string _, CancellationToken _) => Task.FromResult(polls.Dequeue()));
        var engine = Fast(media.Object);
        var recorder = new Recorder();

        var result = await engine.RunAsync(Scene(VideoEditScope.Of(ServerProject)), recorder, CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Ok);
        recorder.Events.Should().Contain(p => p.Gpu == gpu, "отчёт несёт живой снимок очереди GPU");
    }

    // ── SANA-Video 2.5 (SANA-3): съёмка только по тексту, профиль 1344×768 / 5 с ─────

    private static Mock<ILocalVideoMedia> SanaSeam()
    {
        var media = new Mock<ILocalVideoMedia>();
        media.SetupGet(m => m.Available).Returns(true);
        media.SetupGet(m => m.Configured).Returns(true);
        media.Setup(m => m.Installed(It.IsAny<string>())).Returns<string>(id => LocalVideoModels.IsSana25(id));
        return media;
    }

    private static VideoModelInfo Sana(LocalVideoEngine engine) => engine.Models.Single(m => m.Id == LocalVideoEngine.Sana25);

    private static VideoRequest SanaReq(VideoFrameBytes? a = null, VideoFrameBytes? b = null, int sec = 5,
        JsonObject? p = null, ResolvedFormat? format = null) =>
        new(LocalVideoEngine.Sana25, VideoEditScope.Of(ServerProject), "лиса бежит по полю", a, b, sec,
            "16:9", Sound: true, Params: p, Seed: 42, Format: format);

    [Fact]
    public async Task SanaRun_Success_РазмерПрофиля1344x768_ШовНесётМодельБезКадров()
    {
        var media = SanaSeam();
        LocalVideoRequest? sent = null;
        media.Setup(m => m.SubmitAsync(It.IsAny<LocalVideoRequest>(), It.IsAny<CancellationToken>()))
            .Callback<LocalVideoRequest, CancellationToken>((r, _) => sent = r)
            .ReturnsAsync(new LocalVideoSubmitted("t-s", 0, 80, null));
        media.Setup(m => m.PollAsync("t-s", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new LocalVideoPoll(LocalVideoState.Completed, null,
                new LocalVideoFile([9, 9], "video/mp4", ".mp4", HasSound: true), null));
        var engine = Fast(media.Object);

        var result = await engine.RunAsync(SanaReq(), new Recorder(), CancellationToken.None);

        result.Outcome.Should().Be(VideoOutcome.Ok);
        result.File!.Width.Should().Be(1344, "профиль SANA-1: результат 1344×768");
        result.File.Height.Should().Be(768);
        sent!.Model.Should().Be(LocalVideoModels.Sana25);
        sent.FirstFrame.Should().BeEmpty("съёмка только по тексту");
        sent.LastFrame.Should().BeNull();
        sent.Seconds.Should().Be(5);
        sent.Size.Should().Be("full");
        sent.Fast.Should().BeNull();
        sent.Seed.Should().Be(42);
    }

    [Fact]
    public async Task SanaRun_КадрыДлительностьМаксПараметры_ОтказДоШваНульОтправок()
    {
        var media = Untouchable();
        var engine = new LocalVideoEngine(media.Object);
        var max = new ResolvedFormat(FormatModes.Aspect, "16:9", FormatTier.Standard, 1344, 768, "768p",
            FormatPostSteps.Upscale, false, false, null);
        var cases = new (VideoRequest Req, string Reason)[]
        {
            (SanaReq(a: new VideoFrameBytes([1], "image/png")), "только по тексту"),
            (SanaReq(b: new VideoFrameBytes([1], "image/png")), "только по тексту"),
            (SanaReq(a: new VideoFrameBytes([1], "image/png"), b: new VideoFrameBytes([2], "image/png")), "только по тексту"),
            (SanaReq(sec: 4), "5 секунд"),
            (SanaReq(sec: 10), "5 секунд"),
            (SanaReq(format: max), "Макс"),
            (SanaReq(p: new JsonObject { ["fast"] = true }), "fast"),
        };

        foreach (var (req, reason) in cases)
        {
            var result = await engine.RunAsync(req, new Recorder(), CancellationToken.None);
            result.Outcome.Should().Be(VideoOutcome.Rejected, $"{req.DurationSec} с / params={req.Params is not null}");
            result.Error.Should().Contain(reason);
            result.Charged.Should().BeFalse();
        }
        media.Invocations.Should().BeEmpty("отказ происходит в Compose — до чтения и до GPU");
    }

    [Fact]
    public async Task SanaEstimate_EtaИзТаблицыЗамеров_ШовСпрашиваетПодМоделью()
    {
        var media = SanaSeam();
        media.Setup(m => m.QueueLengthAsync(It.IsAny<CancellationToken>())).ReturnsAsync(1);
        LocalVideoRequest? shaped = null;
        media.Setup(m => m.EtaSeconds(It.IsAny<LocalVideoRequest>()))
            .Callback<LocalVideoRequest>(r => shaped = r)
            .Returns(80);
        var engine = new LocalVideoEngine(media.Object);

        var estimate = await engine.EstimateAsync(Sana(engine), SanaReq(), CancellationToken.None);

        estimate.Amount.Should().Be(0);
        estimate.EtaSeconds.Should().Be(80);
        shaped!.Model.Should().Be(LocalVideoModels.Sana25, "время спрашивают по модели: 5 с, full");
        shaped.Seconds.Should().Be(5);
        shaped.Size.Should().Be("full");
        shaped.FirstFrame.Should().BeEmpty();
    }
}
