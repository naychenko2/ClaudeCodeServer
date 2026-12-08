using System.Reflection;
using ClaudeHomeServer.Models;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// C1c (I5, ADR-043 §2): стадия и волна НЕ хранятся — вычисляются. Reflection-сторож
// инварианта: в SessionTeamImplement не появилось ни одного из удалённых стадио-волновых
// свойств, а единственное хранимое поле фазы (Phase) на месте.
//
// Мутация-проверка: вернуть в SessionTeamImplement любое из удалённых свойств →
// соответствующий ассерт краснеет. Тест намеренно дёрганул по именам, а не по типам:
// переименование поля не должно «спастись» от инварианта.
public class NoStoredStageTests
{
    // Полный набор полей, удалённых из SessionTeamImplement в C1c (I5).
    public static readonly string[] RemovedFields =
    [
        "Stage", "StageBeforeDecision", "WaveNumber", "ClosedWave",
        "PlannedWaves", "WaveStartedAt", "WaveActivityAt",
    ];

    [Theory]
    [InlineData("Stage")]
    [InlineData("StageBeforeDecision")]
    [InlineData("WaveNumber")]
    [InlineData("ClosedWave")]
    [InlineData("PlannedWaves")]
    [InlineData("WaveStartedAt")]
    [InlineData("WaveActivityAt")]
    public void ВМоделиНетХранимойСтадииИВолн(string fieldName)
    {
        var property = typeof(SessionTeamImplement)
            .GetProperty(fieldName, BindingFlags.Public | BindingFlags.Instance);

        property.Should().BeNull(
            "поле {0} удалено из SessionTeamImplement (I5, C1c): стадия и волна вычисляются",
            fieldName);
    }

    [Fact]
    public void ЕдинственноеХранимоеПолеФазыНаМесте()
    {
        // Phase — единственное хранимое поле стадии/волн (контракт C1a/C1c):
        // источник правды для проекции TeamStageProjection.
        var phase = typeof(SessionTeamImplement)
            .GetProperty(nameof(SessionTeamImplement.Phase), BindingFlags.Public | BindingFlags.Instance);

        phase.Should().NotBeNull();
        phase!.PropertyType.Should().Be(typeof(TeamImplementPhase));
    }

    [Fact]
    public void EnumСтадийОсталсяДляWireНоНеЯвляетсяПолемМодели()
    {
        // TeamImplementStage жив: wire-токены (ToWireToken) и проекция им пользуются.
        // Храниться он не может — у модели нет свойства этого типа.
        var storedAsStage = typeof(SessionTeamImplement)
            .GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Any(p => p.PropertyType == typeof(TeamImplementStage));

        storedAsStage.Should().BeFalse(
            "ни одно свойство SessionTeamImplement не имеет тип TeamImplementStage (I5)");
    }

    [Fact]
    public void СписокУдалённыхПолейПолный()
    {
        // Страховка от «забытого» поля: ни одно публичное свойство модели не совпадает
        // с именем из списка удалённых (защита от опечатки в InlineData выше).
        var names = typeof(SessionTeamImplement)
            .GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Select(p => p.Name)
            .ToList();

        names.Intersect(RemovedFields).Should().BeEmpty();
    }
}