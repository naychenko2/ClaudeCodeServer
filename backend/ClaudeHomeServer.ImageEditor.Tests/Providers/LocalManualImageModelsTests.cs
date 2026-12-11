using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.ImageEditor.Controllers;
using ClaudeHomeServer.Tests.ImageEditor.Fakes;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.ImageEditor.Providers;

// Ideogram 4.6 NF4 и BEN3 — только ручной выбор в «Картинках» (задача ececa8be): в каталоге при установке на стенде,
// «Авто» и запасные пути их не берут, прежний «Убрать фон» не меняется
public class LocalManualImageModelsTests
{
    private static readonly ImageEditOp[] AllOps = Enum.GetValues<ImageEditOp>();

    private static (LocalImageEditor Editor, LocalImageEditorTests.FakeMedia Media) Editor(bool installed)
    {
        var media = new LocalImageEditorTests.FakeMedia();
        if (installed)
        {
            media.InstalledModels.Add(LocalImageEditor.IdeogramNf4);
            media.InstalledModels.Add(LocalImageEditor.Ben3);
        }
        return (new LocalImageEditor(media) { PollInterval = TimeSpan.FromMilliseconds(1) }, media);
    }

    private static EditTraits T(string? prompt = null, int refs = 0, bool mask = false) =>
        new(mask, refs, false, false, false, prompt, null, false);

    private static ImageBytes Png() => new(TestImages.Png(8, 8), "image/png");

    [Fact]
    public void Без_установки_моделей_в_каталоге_нет()
    {
        var (editor, _) = Editor(installed: false);
        editor.Models.Select(m => m.Id).Should().NotContain([LocalImageEditor.IdeogramNf4, LocalImageEditor.Ben3]);
        new LocalImageEditor(null).Models.Select(m => m.Id).Should().NotContain([LocalImageEditor.IdeogramNf4, LocalImageEditor.Ben3]);
    }

    [Fact]
    public void С_установкой_видны_только_вручную_и_с_честными_возможностями()
    {
        var (editor, _) = Editor(installed: true);
        var ideogram = editor.Models.Single(m => m.Id == LocalImageEditor.IdeogramNf4);
        var ben3 = editor.Models.Single(m => m.Id == LocalImageEditor.Ben3);

        ideogram.ManualOnly.Should().BeTrue();
        ideogram.Caps.Ops.Should().BeEquivalentTo([ImageEditOp.Generate, ImageEditOp.Edit]);
        ideogram.Caps.Mask.Should().Be(MaskSupport.None);
        ideogram.Caps.MaxReferences.Should().Be(0);
        ideogram.Caps.Format!.Aspects.Should().Equal("1:1");
        ideogram.Label.Should().Contain("некоммерч");
        ben3.ManualOnly.Should().BeTrue();
        ben3.Caps.Ops.Should().Equal(ImageEditOp.RemoveBackground);
        editor.Models.Where(m => m.Id is not (LocalImageEditor.IdeogramNf4 or LocalImageEditor.Ben3))
            .Should().OnlyContain(m => !m.ManualOnly);

        var dto = ImageEditCatalog.Build([editor], LocalImageEditor.ProviderKey, null).Providers.Single().Models;
        dto.Single(m => m.Id == LocalImageEditor.Ben3).ManualOnly.Should().BeTrue();
        dto.Single(m => m.Id == LocalImageEditor.QwenImage).ManualOnly.Should().BeNull();
    }

    // Регрессия «Авто»: на любой операции и с любыми признаками выбор тот же, что без установленных моделей
    [Theory]
    [InlineData("кот на подоконнике", 0, false)]
    [InlineData("афиша с надписью «НОЧНОЙ САД»", 0, false)]
    [InlineData("сделай теплее", 1, false)]
    [InlineData("убери провод", 0, true)]
    public void Авто_не_меняется_от_установки(string prompt, int refs, bool mask)
    {
        var (before, _) = Editor(installed: false);
        var (after, _) = Editor(installed: true);
        foreach (var op in AllOps)
        {
            var a = before.Route(op, EditMode.Auto, T(prompt, refs, mask));
            var b = after.Route(op, EditMode.Auto, T(prompt, refs, mask));
            b?.Model.Id.Should().Be(a?.Model.Id, op.ToString());
            b?.Model.ManualOnly.Should().NotBe(true, op.ToString());
        }
        after.PickModel(ImageEditOp.RemoveBackground, EditMode.Auto, T()).Should().BeNull("локального «Авто» фона как не было, так и нет");
    }

    [Fact]
    public void Таблица_маршрутов_не_подставляет_ручную_модель_даже_если_её_туда_вписали()
    {
        var (editor, _) = Editor(installed: true);
        RouteRule[] table =
        [
            new("bad", [ImageEditOp.Generate, ImageEditOp.RemoveBackground], RouteTrait.None, RouteTrait.None,
                [LocalImageEditor.IdeogramNf4, LocalImageEditor.Ben3, LocalImageEditor.QwenImageTurbo], "проверка"),
        ];

        LocalImageRouting.Pick(table, editor.Models, ImageEditOp.Generate, T("кот"))!.Model.Id.Should().Be(LocalImageEditor.QwenImageTurbo);
        LocalImageRouting.Pick(table, editor.Models, ImageEditOp.RemoveBackground, T())?.Model.Id
            .Should().NotBe(LocalImageEditor.Ben3);
    }

    [Fact]
    public async Task BEN3_явным_выбором_уходит_в_шов_одной_картинкой()
    {
        var (editor, media) = Editor(installed: true);
        var req = new ImageEditRequest(ImageEditOp.RemoveBackground, "", Png(), null, [], 1, null, null, LocalImageEditor.Ben3, null);

        var result = await editor.RunAsync(req, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Ok, result.Error);
        var run = media.Submitted.Single();
        run.Model.Should().Be(LocalImageEditor.Ben3);
        run.Op.Should().Be(LocalImageOp.Edit);
        run.Images.Should().ContainSingle();
    }

    [Fact]
    public async Task Убрать_фон_локально_без_явного_BEN3_отказ_без_запуска()
    {
        var (editor, media) = Editor(installed: true);
        var req = new ImageEditRequest(ImageEditOp.RemoveBackground, "", Png(), null, [], 1, null, null, LocalImageEditor.QwenImage, null);

        var result = await editor.RunAsync(req, new Progress<EditProgress>(), default);

        result.Outcome.Should().Be(EditOutcome.Rejected);
        result.Error.Should().Contain("BEN3");
        media.Submitted.Should().BeEmpty();
    }

    [Fact]
    public async Task Ideogram_генерация_и_правка_уходят_в_шов_с_моделью()
    {
        var (editor, media) = Editor(installed: true);
        var gen = new ImageEditRequest(ImageEditOp.Generate, "афиша", null, null, [], 2, "1:1", null, LocalImageEditor.IdeogramNf4, null);
        var edit = new ImageEditRequest(ImageEditOp.Edit, "сделай круг синим", Png(), null, [], 1, null, null, LocalImageEditor.IdeogramNf4, null);

        (await editor.RunAsync(gen, new Progress<EditProgress>(), default)).Outcome.Should().Be(EditOutcome.Ok);
        (await editor.RunAsync(edit, new Progress<EditProgress>(), default)).Outcome.Should().Be(EditOutcome.Ok);

        var runs = media.Submitted.ToList();
        runs.Should().HaveCount(3, "два варианта генерации — два прогона, и одна правка");
        runs.Should().OnlyContain(r => r.Model == LocalImageEditor.IdeogramNf4);
        runs.Take(2).Should().OnlyContain(r => r.Op == LocalImageOp.Generate && r.Images.Count == 0);
        runs[2].Op.Should().Be(LocalImageOp.Edit);
        runs[2].Images.Should().ContainSingle();
    }

    [Fact]
    public async Task Ideogram_отказывает_в_образцах_и_маске_без_запуска()
    {
        var (editor, media) = Editor(installed: true);
        var withRef = new ImageEditRequest(ImageEditOp.Edit, "сделай синим", Png(), null,
            [new ReferenceImage(TestImages.Png(8, 8), "image/png", ReferenceRole.Style, null)], 1, null, null, LocalImageEditor.IdeogramNf4, null);
        var withMask = new ImageEditRequest(ImageEditOp.Edit, "сделай синим", Png(), Png(), [], 1, null, null, LocalImageEditor.IdeogramNf4, null);

        (await editor.RunAsync(withRef, new Progress<EditProgress>(), default)).Outcome.Should().Be(EditOutcome.Rejected);
        (await editor.RunAsync(withMask, new Progress<EditProgress>(), default)).Outcome.Should().Be(EditOutcome.Rejected);
        media.Submitted.Should().BeEmpty();
    }
}
