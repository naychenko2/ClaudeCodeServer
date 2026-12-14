using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// C1c (I5): удаление хранения стадии и волн НЕ меняет wire-контракт. Снапшот-тест
// замирает то, что видит фронт:
//   1. wire-токены стадии (ToWireToken, camelCase) — все семь значений и фолбэк;
//   2. форму сообщений TeamImplementMessage и TeamWavePulseMessage: имена и порядок
//      полей, дискриминаторы типов. Поля WaveNumber/PlannedWaves в сообщениях ОСТАЛИСЬ:
//      это вычисленные снимки состояния (TeamStageReader.ReadWave / WaveView), а не
//      хранимые поля сессии — контракт «wire-токены прежние» их сохраняет.
//
// Мутация-проверка: переименовать токен (например "awaitingDecision" → "awaiting_decision")
// или поле сообщения → тест краснеет.
public class WireTokenSnapshotTests
{
    [Theory]
    [InlineData(TeamImplementStage.Interview, "interview")]
    [InlineData(TeamImplementStage.Planning, "planning")]
    [InlineData(TeamImplementStage.Confirming, "confirming")]
    [InlineData(TeamImplementStage.Wave, "wave")]
    [InlineData(TeamImplementStage.AwaitingDecision, "awaitingDecision")]
    [InlineData(TeamImplementStage.Checking, "checking")]
    [InlineData(TeamImplementStage.Idle, "idle")]
    public void WireТокеныСтадийПрежние(TeamImplementStage stage, string expected)
    {
        stage.ToWireToken().Should().Be(expected);
    }

    [Fact]
    public void ФолбэкТокенаПрежний()
    {
        // Фолбэк (неизвестное значение enum) — "planning": прежняя защита от пустого бейджа.
        ((TeamImplementStage)999).ToWireToken().Should().Be("planning");
    }

    [Fact]
    public void ФормаTeamImplementMessageПрежняя()
    {
        // Дискриминатор и состав полей сообщения состояния режима — один в один до C1c.
        // Бюджет итерации снят (фича «Снять бюджетные лимиты», 12.12.2026): поля Budget
        // в снимке больше нет — критерий c1 приёмки.
        var msg = new TeamImplementMessage(true, "wave", 2, true, null, null, null,
            null, 3, true, false, false, 4);

        msg.Type.Should().Be("team_implement");
        PropertyNames(typeof(TeamImplementMessage)).Should().Equal(
            "Active", "Stage", "WaveNumber", "AutoWaves", "CoordinatorPersonaId",
            "PlannerPersonaId", "ExecutorPersonaIds", "PlanCardId",
            "PlannedWaves", "CoordinatorNoCode", "Stopped", "ModeLocked", "PlanVersion");
        // Stage — строковый wire-токен (не enum): контракт фронта не зависит от модели.
        typeof(TeamImplementMessage).GetProperty("Stage")!.PropertyType
            .Should().Be(typeof(string));
    }

    [Fact]
    public void ФормаTeamWavePulseMessageПрежняя()
    {
        // Пульс волны: Stage/WaveNumber/PlannedWaves — вычисленные значения (снапшот
        // BuildWaveSnapshot), хранимых полей сессии здесь нет и не было.
        var msg = new TeamWavePulseMessage("wave", 2, 3, 4, 5,
            DateTime.UtcNow, 60, "alive");

        msg.Type.Should().Be("team_wave_pulse");
        PropertyNames(typeof(TeamWavePulseMessage)).Should().Equal(
            "Stage", "WaveNumber", "PlannedWaves", "TasksActive", "TasksTotal",
            "LastActivityAt", "QuietSeconds", "Liveness");
    }

    // Имена публичных свойств-позиционных параметров в порядке объявления.
    private static IReadOnlyList<string> PropertyNames(Type recordType) =>
        recordType.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Where(p => p.DeclaringType == recordType)
            .Select(p => p.Name)
            .ToList();
}