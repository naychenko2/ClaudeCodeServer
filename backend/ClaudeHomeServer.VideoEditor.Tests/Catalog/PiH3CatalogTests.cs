using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.VideoEditor;
using ClaudeHomeServer.Services.VideoEditor.Catalog;
using ClaudeHomeServer.Services.VideoEditor.Engines;
using FluentAssertions;
using Moq;
using Xunit;

namespace ClaudeHomeServer.VideoEditor.Tests.Catalog;

// pi-H3 1.5 — ручной выбор в «Видео» (задача ececa8be): только проверенный профиль, «Авто» не меняется
public class PiH3CatalogTests
{
    private static LocalVideoEngine Engine(bool installed)
    {
        var media = new Mock<ILocalVideoMedia>();
        media.SetupGet(m => m.Available).Returns(true);
        media.SetupGet(m => m.Configured).Returns(true);
        media.Setup(m => m.Installed(It.IsAny<string>())).Returns<string>(id => installed && LocalVideoModels.IsPiH3(id));
        return new LocalVideoEngine(media.Object);
    }

    private static readonly VideoFrameBytes Frame = new([1, 2], "image/png");

    [Fact]
    public void Без_установки_на_стенде_модели_в_каталоге_нет()
    {
        var e = Engine(installed: false);
        e.Models.Should().NotContain(m => m.Id == LocalVideoEngine.PiH3);
        VideoCatalog.Pick(e, LocalVideoEngine.PiH3, new VideoCatalog.Need(true, true, 5)).Should().BeNull();
        // Остальные локальные на месте
        e.Models.Select(m => m.Id).Should().Contain([LocalVideoEngine.MiniMaxH3, LocalVideoEngine.Ltx25, LocalVideoEngine.Kandinsky6Lite]);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public void Авто_выбирает_как_раньше_и_с_установленной_pi_H3(bool frameA, bool frameB)
    {
        var need = new VideoCatalog.Need(frameA, frameB, 5);
        var before = VideoCatalog.Pick(Engine(installed: false), VideoCatalog.AutoModelId, need);
        var after = VideoCatalog.Pick(Engine(installed: true), VideoCatalog.AutoModelId, need);

        after?.Id.Should().Be(before?.Id).And.NotBe(LocalVideoEngine.PiH3);
        if (frameA) after!.Id.Should().Be(LocalVideoEngine.MiniMaxH3);
    }

    [Fact]
    public void Ручной_выбор_только_с_двумя_кадрами_и_5_с()
    {
        var e = Engine(installed: true);
        VideoCatalog.Pick(e, LocalVideoEngine.PiH3, new VideoCatalog.Need(true, true, 5))!.Id.Should().Be(LocalVideoEngine.PiH3);
        VideoCatalog.Pick(e, LocalVideoEngine.PiH3, new VideoCatalog.Need(true, false, 5)).Should().BeNull();
        VideoCatalog.Pick(e, LocalVideoEngine.PiH3, new VideoCatalog.Need(false, false, 5)).Should().BeNull();
        VideoCatalog.Pick(e, LocalVideoEngine.PiH3, new VideoCatalog.Need(true, true, 10)).Should().BeNull();
    }

    [Fact]
    public void Каталог_честный_профиль_768p_16_9_звук_ручной()
    {
        var e = Engine(installed: true);
        var dto = VideoCatalogView.Build([e], new VideoEditScope("s", new Project { Id = "p", RootPath = "/p" })).Providers
            .Single().Models.Single(m => m.Id == LocalVideoEngine.PiH3);

        dto.Experimental.Should().BeTrue();
        dto.LastFrame.Should().BeTrue();
        dto.Durations.Should().Equal(5);
        dto.Aspects.Should().Equal("16:9");
        dto.Hint.Should().Contain("1344×768");
        var tier = dto.Format!.Tiers.Should().ContainSingle().Which;
        tier.Tier.Should().Be(FormatTier.Standard);
        // H3 не тронут: остаётся в «Авто» и с прежними ступенями
        e.Models.Single(m => m.Id == LocalVideoEngine.MiniMaxH3).ManualOnly.Should().BeFalse();
        e.ParamNames(e.Models.Single(m => m.Id == LocalVideoEngine.PiH3)).Should().BeEmpty();
    }

    private static VideoRequest Req(VideoFrameBytes? a, VideoFrameBytes? b, int sec = 5, System.Text.Json.Nodes.JsonObject? p = null) =>
        new(LocalVideoEngine.PiH3, new VideoEditScope("s", new Project { Id = "p", RootPath = "/p" }), "лиса бежит", a, b, sec, Params: p);

    [Fact]
    public void Compose_несёт_модель_оба_кадра_и_размер_full()
    {
        var (run, error) = LocalVideoEngine.Compose(Req(Frame, new VideoFrameBytes([3], "image/png")));
        error.Should().BeNull();
        run!.Model.Should().Be(LocalVideoModels.PiH3);
        run.FirstFrame.Should().Equal(1, 2);
        run.LastFrame.Should().Equal(3);
        run.Seconds.Should().Be(5);
        run.Size.Should().Be("full");
    }

    [Fact]
    public void Compose_отказывает_без_кадра_B_по_длительности_и_параметрам()
    {
        LocalVideoEngine.Compose(Req(Frame, null)).Error.Should().Contain("кадр B");
        LocalVideoEngine.Compose(Req(null, Frame)).Error.Should().Contain("кадр A");
        LocalVideoEngine.Compose(Req(Frame, Frame, 10)).Error.Should().Contain("5 секунд");
        LocalVideoEngine.Compose(Req(Frame, Frame, p: new() { ["fast"] = true })).Error.Should().Contain("fast");
    }
}
