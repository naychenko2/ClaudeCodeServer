using System.Text.Json.Nodes;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6P-GPU (подзадача cd207ed3): разбор /state арбитра GPU и признаки вытеснения/занятости.
public sealed class HarnessGpuArbiterTests
{
    private const string ReadyState =
        "{\"engine\": \"ready\", \"reasons\": [], \"yields\": 54, \"returns\": 55, "
        + "\"last_yield_s\": 0.9, \"last_return_s\": 20.57, \"mode\": \"exclusive\", "
        + "\"quiet_left_s\": null, \"comfy_alive\": true, \"leases\": {}, \"ts\": 1797297061.37}";

    [Fact]
    public void Parse_НастоящееСостояниеАрбитра_ДаётВсеПоля()
    {
        var state = HarnessGpuArbiter.Parse(ReadyState);
        state.Should().NotBeNull();
        state!.Engine.Should().Be("ready");
        state.Mode.Should().Be("exclusive");
        state.Yields.Should().Be(54);
        state.Returns.Should().Be(55);
        state.ComfyAlive.Should().BeTrue();
        state.LeaseCount.Should().Be(0);
        state.NotReady.Should().BeFalse();
    }

    [Fact]
    public void Parse_ПолеBonsaiКакСтароеИмяEngine_Читается()
    {
        var state = HarnessGpuArbiter.Parse("{\"bonsai\":\"yielded\",\"leases\":{\"a\":1}}");
        state!.Engine.Should().Be("yielded");
        state.NotReady.Should().BeTrue("не ready — движок отдал карту");
        state.LeaseCount.Should().Be(1, "аренда от CCS на карте");
    }

    [Fact]
    public void Parse_ПустойИлиБитыйТекст_ВозвращаетNull()
    {
        HarnessGpuArbiter.Parse("").Should().BeNull();
        HarnessGpuArbiter.Parse("не json").Should().BeNull();
        HarnessGpuArbiter.Parse("[]").Should().BeNull();
    }

    [Fact]
    public void Evicted_СчётчикиСдвинулисьВОкне_Вытеснение()
    {
        var before = HarnessGpuArbiter.Parse(ReadyState)!;
        var after = HarnessGpuArbiter.Parse(ReadyState.Replace("\"yields\": 54", "\"yields\": 55"))!;
        HarnessGpuArbiter.Evicted(before, after).Should().BeTrue(
            "yield в окне прогона — движок вытеснялся");
    }

    [Fact]
    public void Evicted_ДвижокНеReady_Вытеснение()
    {
        var before = HarnessGpuArbiter.Parse(ReadyState)!;
        var after = HarnessGpuArbiter.Parse(ReadyState.Replace("\"engine\": \"ready\"", "\"engine\": \"yielded\""))!;
        HarnessGpuArbiter.Evicted(before, after).Should().BeTrue();
    }

    [Fact]
    public void Evicted_НетСнимка_Неизвестно_АНеЛожноеНет()
    {
        var state = HarnessGpuArbiter.Parse(ReadyState)!;
        HarnessGpuArbiter.Evicted(null, state).Should().BeNull();
        HarnessGpuArbiter.Evicted(state, null).Should().BeNull();
        HarnessGpuArbiter.Evicted(state, state).Should().BeFalse();
    }

    [Fact]
    public void Busy_ГотовИБезАренд_Ложь_НеГотовИлиАренда_Истина_НетСнимка_Null()
    {
        HarnessGpuArbiter.Busy(HarnessGpuArbiter.Parse(ReadyState)).Should().BeFalse();
        HarnessGpuArbiter.Busy(HarnessGpuArbiter.Parse(ReadyState.Replace("\"leases\": {}", "\"leases\": {\"x\":{\"ttl_s\":5}}")))
            .Should().BeTrue();
        HarnessGpuArbiter.Busy(HarnessGpuArbiter.Parse(ReadyState.Replace("\"engine\": \"ready\"", "\"engine\": \"waiting-vram\"")))
            .Should().BeTrue();
        HarnessGpuArbiter.Busy(null).Should().BeNull("неизвестное — не «свободно»");
    }

    [Fact]
    public void Contention_НесётДоПослеИВытеснение_БезСырогоТекста()
    {
        var before = HarnessGpuArbiter.Parse(ReadyState)!;
        var after = HarnessGpuArbiter.Parse(ReadyState.Replace("\"returns\": 55", "\"returns\": 56"))!;
        var contention = HarnessGpuArbiter.Contention("http://192.168.7.207:18031", before, before, after);
        contention["evicted"]!.GetValue<bool>().Should().BeTrue();
        contention["returnDelta"]!.GetValue<long>().Should().Be(1);
        contention["unknown"]!.GetValue<bool>().Should().BeFalse();
        contention["before"]!["yields"]!.GetValue<long>().Should().Be(54);
        contention["seriesStart"]!["engine"]!.GetValue<string>().Should().Be("ready");
    }

    [Fact]
    public void Состояние_БезНеизмеренныхПолей_ПишетсяNull()
    {
        var state = HarnessGpuArbiter.Parse("{\"engine\":\"ready\"}");
        state!.Yields.Should().BeNull("недоступное — null, а не ноль");
        state.Returns.Should().BeNull();
        state.ToJson()["yields"].Should().BeNull();
    }
}
