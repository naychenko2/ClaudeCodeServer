using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.VideoEditor;
using ClaudeHomeServer.Services.VideoEditor.Catalog;
using ClaudeHomeServer.Services.VideoEditor.Engines;
using FluentAssertions;
using Moq;
using Xunit;

namespace ClaudeHomeServer.VideoEditor.Tests.Catalog;

// SANA-Video 2.5 — ручной выбор в «Видео» (SANA-3): съёмка только по тексту, «Авто» и умолчания не меняются;
// лицензия из SANA-1 c1 (MiniMax H3 + LTX-2), профиль проверен на стенде (1344×768, 5 с)
public class Sana25CatalogTests
{
    private static readonly VideoEditScope Scope = new("s", new Project { Id = "p", RootPath = "/p" });

    private static LocalVideoEngine Engine(bool installed)
    {
        var media = new Mock<ILocalVideoMedia>();
        media.SetupGet(m => m.Available).Returns(true);
        media.SetupGet(m => m.Configured).Returns(true);
        media.Setup(m => m.Installed(It.IsAny<string>())).Returns<string>(id => installed && LocalVideoModels.IsSana25(id));
        return new LocalVideoEngine(media.Object);
    }

    private static readonly VideoFrameBytes Frame = new([1, 2], "image/png");

    // ── Видимость в каталоге: только установка (SanaManualOnly) ─────────────────────

    [Fact]
    public void Без_установки_и_без_шва_модели_в_каталоге_нет()
    {
        var e = Engine(installed: false);
        e.Models.Should().NotContain(m => m.Id == LocalVideoEngine.Sana25);
        VideoCatalog.Pick(e, LocalVideoEngine.Sana25, new VideoCatalog.Need(false, false, 5)).Should().BeNull();
        // Шва нет вовсе (вертикаль Images выключена): необязательная модель тоже не появляется
        new LocalVideoEngine(null).Models.Should().NotContain(m => m.Id == LocalVideoEngine.Sana25);
        // Остальные локальные на месте
        e.Models.Select(m => m.Id).Should().Contain(
            [LocalVideoEngine.MiniMaxH3, LocalVideoEngine.Ltx25, LocalVideoEngine.Kandinsky6Lite]);
    }

    [Theory]
    [InlineData(false, false, 5)]
    [InlineData(true, false, 5)]
    [InlineData(true, true, 5)]
    [InlineData(true, false, 3)]
    [InlineData(true, true, 10)]
    public void Авто_с_установкой_выбирает_как_без_неё_и_никогда_Sana(bool frameA, bool frameB, int sec)
    {
        var need = new VideoCatalog.Need(frameA, frameB, sec);
        var before = VideoCatalog.Pick(Engine(installed: false), VideoCatalog.AutoModelId, need);
        var after = VideoCatalog.Pick(Engine(installed: true), VideoCatalog.AutoModelId, need);

        after?.Id.Should().Be(before?.Id, "порядок и выбор соседей не меняются установкой SANA").And.NotBe(LocalVideoEngine.Sana25);
    }

    [Fact]
    public void Ручной_выбор_только_по_тексту_и_5_с()
    {
        var e = Engine(installed: true);
        VideoCatalog.Pick(e, LocalVideoEngine.Sana25, new VideoCatalog.Need(false, false, 5))!.Id
            .Should().Be(LocalVideoEngine.Sana25);
        VideoCatalog.Pick(e, LocalVideoEngine.Sana25, new VideoCatalog.Need(true, false, 5)).Should().BeNull();
        VideoCatalog.Pick(e, LocalVideoEngine.Sana25, new VideoCatalog.Need(false, true, 5)).Should().BeNull();
        VideoCatalog.Pick(e, LocalVideoEngine.Sana25, new VideoCatalog.Need(true, true, 5)).Should().BeNull();
        VideoCatalog.Pick(e, LocalVideoEngine.Sana25, new VideoCatalog.Need(false, false, 10)).Should().BeNull();
    }

    [Fact]
    public void Каталог_честный_профиль_только_текст_звук_5с_ручной_лицензия_SANA1()
    {
        var e = Engine(installed: true);
        var sana = e.Models.Single(m => m.Id == LocalVideoEngine.Sana25);
        var dto = VideoCatalogView.Build([e], Scope).Providers.Single()
            .Models.Single(m => m.Id == LocalVideoEngine.Sana25);

        sana.ManualOnly.Should().BeTrue("только ручной выбор: «Авто» и умолчания её не берут");
        sana.Caps.FirstFrame.Should().BeFalse("съёмка только по тексту: узлов загрузки кадров в графе нет");
        sana.Caps.LastFrame.Should().BeFalse();
        sana.Caps.Sound.Should().BeTrue("звук генерирует сам сэмплер, как у H3");
        sana.Caps.PriceUnit.Should().Be(VideoPriceUnits.Free);
        sana.Caps.Durations.Should().Equal(5);
        sana.Caps.Aspects.Should().Equal("16:9");
        sana.Caps.License.Label.Should().Be("MiniMax H3 + LTX-2: коммерция до $10 млн выручки, вне ЕС/UK/KR/US");
        sana.Caps.License.Kind.Should().Be(VideoLicenseKind.Permissive, "подтверждённая лицензия SANA-1, не NotStated");
        sana.Hint.Should().Be("Экспериментальная, только по тексту. Качество против H3/LTX не сравнивалось");

        dto.Experimental.Should().BeTrue("ManualOnly виден в каталоге как «экспериментальная»");
        dto.Sound.Should().BeTrue();
        dto.LastFrame.Should().BeFalse();
        dto.Durations.Should().Equal(5);
        dto.Aspects.Should().Equal("16:9");
        dto.License.Should().Be(sana.Caps.License.Label);
        dto.Hint.Should().Be(sana.Hint);
        // Формат: одна ступень Standard 16:9 — портрета, половины (768×448) и «Макс» нет
        var tier = dto.Format!.Tiers.Should().ContainSingle().Which;
        tier.Tier.Should().Be(FormatTier.Standard);
        tier.Label.Should().Be("768p");
        tier.Sizes.Keys.Should().Equal("16:9");
        tier.Sizes["16:9"].Should().Be(new FormatSize(1344, 768));
        tier.PostStep.Should().BeNull("'Макс' не даётся: латентов у съёмки нет");
        // H3 не тронут: остаётся в «Авто» и с прежними ступенями
        e.Models.Single(m => m.Id == LocalVideoEngine.MiniMaxH3).ManualOnly.Should().BeFalse();
        e.ParamNames(sana).Should().BeEmpty();
    }

    // ── ComposeSana25 (SanaCompose): профиль и отказы до отправки ────────────────────

    private static VideoRequest Req(VideoFrameBytes? a = null, VideoFrameBytes? b = null, int sec = 5,
        JsonObject? p = null, ResolvedFormat? format = null) =>
        new(LocalVideoEngine.Sana25, Scope, "лиса бежит по полю", a, b, sec, Params: p, Seed: 42, Format: format);

    [Fact]
    public void Compose_несёт_модель_без_кадров_full_и_5_с()
    {
        var (run, error) = LocalVideoEngine.Compose(Req());

        error.Should().BeNull();
        run!.Model.Should().Be(LocalVideoModels.Sana25);
        run.FirstFrame.Should().BeEmpty("кадров нет: съёмка только по тексту");
        run.LastFrame.Should().BeNull();
        run.Seconds.Should().Be(5);
        run.Size.Should().Be("full");
        run.Fast.Should().BeNull("ускоренного режима у SANA нет");
        run.Seed.Should().Be(42);
        run.Prompt.Should().Be("лиса бежит по полю");
    }

    [Fact]
    public void Compose_отказывает_кадрам_длительности_Максу_и_параметрам()
    {
        LocalVideoEngine.Compose(Req(Frame, null)).Error.Should().Contain("только по тексту");
        LocalVideoEngine.Compose(Req(null, Frame)).Error.Should().Contain("только по тексту");
        LocalVideoEngine.Compose(Req(Frame, Frame)).Error.Should().Contain("только по тексту");
        LocalVideoEngine.Compose(Req(sec: 4)).Error.Should().Contain("5 секунд");
        LocalVideoEngine.Compose(Req(sec: 10)).Error.Should().Contain("5 секунд");
        LocalVideoEngine.Compose(Req(p: new() { ["fast"] = true })).Error.Should().Contain("fast");
        // «Макс» (PostStep=upscale): ступени у SANA нет, увеличение латентом невозможно
        var max = new ResolvedFormat(FormatModes.Aspect, "16:9", FormatTier.Max, null, null, null,
            FormatPostSteps.Upscale, true, false, null);
        LocalVideoEngine.Compose(Req(format: max)).Error.Should().Contain("Макс");
    }
}
