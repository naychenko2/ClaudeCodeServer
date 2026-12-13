using System.Reflection;
using ClaudeHomeServer.Protocol;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Contract;

/// <summary>
/// Сторож split-моста (OC-ISO, разрез §2.2 У4; образец — RelayProtocolGuardTests/G6):
/// перечень операций моста замкнут, числа каналов зеркалят канал исполнения. Новая операция
/// или канал без правки allow-list ниже красит сборку. Правка allow-list — осознанное
/// решение с ревью, а не побочный эффект. Кто что шлёт — проверяется кадровыми тестами
/// SplitBridgeProtocolTests; здесь — замкнутость перечня и явная классификация каждой
/// операции по стороне (RP-1 п.10: новая операция ⇒ явно в StdinOps или OuterDenied).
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
    public void КаждаяОперация_РовноОднаСторона()
    {
        // Механический сторож (RP-1 п.10): новая операция обязан явно отнесена к стороне —
        // в StdinOps (разрешено снаружи) либо в OuterDenied (запрещено). Операция вне
        // классификации красит сборку: решение о стороне — осознанная правка с ревью,
        // а не побочный эффект добавления в All. Сам IsAllowed default-deny (снаружи
        // пропущены только StdinOps), но сторож не даёт перечням разойтись с All
        foreach (var op in SplitBridgeOps.All)
            (SplitBridgeOps.StdinOps.Contains(op) ^ SplitBridgeOps.OuterDenied.Contains(op)).Should()
                .BeTrue($"операция «{op}» должна входить ровно в один набор: StdinOps или OuterDenied");

        SplitBridgeOps.StdinOps.Concat(SplitBridgeOps.OuterDenied)
            .Should().BeEquivalentTo(SplitBridgeOps.All,
                "классификация покрывает весь перечень операций: без пробелов и без дублей");

        // Сторож связывает IsAllowed с перечнями (RP-1u п.3): провайдинг-хардкод, не
        // читающий StdinOps, красит сборку — из наружной стороны допускается РОВНО
        // членство в StdinOps, а не «то, что сейчас разрешено по факту»
        foreach (var op in SplitBridgeOps.All)
            SplitBridgeOps.IsAllowed(SplitBridgeSide.Outer, op)
                .Should().Be(SplitBridgeOps.StdinOps.Contains(op),
                    $"IsAllowed(Outer, «{op}») должен совпадать с членством в StdinOps");
    }

    [Fact]
    public void ПеречниОпераций_ЗащищеныОтМутации()
    {
        // RP-1u п.2: перечни обёрнуты в Array.AsReadOnly — приведение к IList<string>
        // не даёт изменить общий набор фильтра стороны через публичный API
        ((IList<string>)SplitBridgeOps.All).IsReadOnly.Should().BeTrue("All — защищённый перечень");
        ((IList<string>)SplitBridgeOps.StdinOps).IsReadOnly.Should().BeTrue("StdinOps — защищённый перечень");
        ((IList<string>)SplitBridgeOps.OuterDenied).IsReadOnly.Should().BeTrue("OuterDenied — защищённый перечень");
    }

    [Fact]
    public void КаналыКадра_ЗеркалятКаналИсполнения()
    {
        // Кадровка моста — тот же формат кадра, что у канала исполнения (DeviceExecProtocol):
        // числа каналов не должны разойтись, иначе слушатель пары прочитает чужой канал.
        // Зеркалирование — перебор по enum (RP-1u п.4), а не захардкоженная таблица: новый
        // канал моста без зеркала в DeviceExecFrameChannel (или с другим числом) красит
        // сборку, зеркало не нужно добавлять вручную
        foreach (var channel in Enum.GetValues<SplitBridgeChannel>())
        {
            var name = channel.ToString();
            var mirrored = Enum.TryParse<DeviceExecFrameChannel>(name, out var mirror);
            mirrored.Should().BeTrue(
                $"канал моста «{name}» обязан иметь зеркало в DeviceExecFrameChannel — новый канал есть осознанная правка, а не побочный эффект");
            ((byte)channel).Should().Be((byte)mirror,
                $"канал «{name}»: числа каналов моста и исполнения не должны разойтись");
        }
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