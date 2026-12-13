using System.Reflection;
using ClaudeHomeServer.Protocol;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Contract;

/// <summary>
/// Сторож split-моста (OC-ISO, разрез §2.2 У4; образец — RelayProtocolGuardTests/G6):
/// перечень операций моста замкнут, числа каналов зеркалят канал исполнения. Новая операция
/// или канал без правки allow-list ниже красит сборку. Правка allow-list — осознанное
/// решение с ревью, а не побочный эффект. Сторона операций (кто что шлёт) проверяется
/// кадровыми тестами SplitBridgeProtocolTests — здесь только замкнутость перечня.
/// </summary>
public sealed class SplitBridgeGuardTests
{
    // Замкнутый allow-list операций моста: данные stdin и его конец, вывод, код выхода
    // и служебный кадр. Из наружной стороны пропущены ровно stdin и stdin-eof
    // (фильтр стороны — SplitBridgeOps.IsAllowed, отрицательные тесты — в SplitBridgeProtocolTests).
    private static readonly string[] AllowedOperations = ["stdin", "stdin-eof", "stdout", "stderr", "exit", "control"];

    private static IEnumerable<string> Constants(Type type) =>
        type.GetFields(BindingFlags.Public | BindingFlags.Static)
            .Where(f => f.IsLiteral && f.FieldType == typeof(string))
            .Select(f => (string)f.GetRawConstantValue()!);

    [Fact]
    public void ОперацииМоста_РовноAllowList()
    {
        Constants(typeof(SplitBridgeOps)).Should().BeEquivalentTo(AllowedOperations,
            "новая операция split-моста — только с правкой allow-list сторожа");
        SplitBridgeOps.All.Should().BeEquivalentTo(AllowedOperations);
    }

    [Fact]
    public void КаналыКадра_ЗеркалятКаналИсполнения()
    {
        // Кадровка моста — тот же формат кадра, что у канала исполнения (DeviceExecProtocol):
        // числа каналов не должны разойтись, иначе слушатель пары прочитает чужой канал
        ((byte)SplitBridgeChannel.Stdin).Should().Be((byte)DeviceExecFrameChannel.Stdin);
        ((byte)SplitBridgeChannel.Stdout).Should().Be((byte)DeviceExecFrameChannel.Stdout);
        ((byte)SplitBridgeChannel.Stderr).Should().Be((byte)DeviceExecFrameChannel.Stderr);
        ((byte)SplitBridgeChannel.Exit).Should().Be((byte)DeviceExecFrameChannel.Exit);
        ((byte)SplitBridgeChannel.StdinEof).Should().Be((byte)DeviceExecFrameChannel.StdinEof);
        ((byte)SplitBridgeChannel.Control).Should().Be((byte)DeviceExecFrameChannel.Control);
    }

    [Fact]
    public void КаждыйКанал_МаппитсяВОперациюИНаоборот()
    {
        // Замкнутость в обе стороны: у каждого канала моста есть операция allow-list,
        // и каждая операция allow-list достижима каналом — «безымянных» путей в протокол нет
        foreach (var channel in Enum.GetValues<SplitBridgeChannel>())
            SplitBridgeProtocol.OperationOf(channel).Should().NotBeNull();

        var operations = Enum.GetValues<SplitBridgeChannel>()
            .Select(SplitBridgeProtocol.OperationOf)
            .Where(op => op is not null)
            .Cast<string>()
            .ToList();
        operations.Should().BeEquivalentTo(AllowedOperations);
    }
}