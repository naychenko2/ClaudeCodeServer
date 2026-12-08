using System.Text.RegularExpressions;
using ClaudeHomeServer.Services.TestRuns;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.TestRuns;

/// <summary>
/// Сверка scripts/pregate-affected.py с C#-константами: потолок параллельности сборки
/// (-m:6) — то же значение, что TestRunService.MaxCpuCountArg, и маркер собранного slnx —
/// тот же префикс, что PregateService.BuiltSlnxMarker. Скрипт живёт в дереве ветки,
/// константы — в серверном коде: расхождение молча сломало бы либо потолок, либо
/// регистрацию отпечатка предгейтом.
/// </summary>
public class PregateScriptTests
{
    private static string ScriptPath()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (; dir != null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "scripts", "pregate-affected.py");
            if (File.Exists(candidate)) return candidate;
        }
        throw new FileNotFoundException("Не найден scripts/pregate-affected.py вверх от " + AppContext.BaseDirectory);
    }

    [Fact]
    public void Скрипт_ПотолокПараллельностиРавенMaxCpuCountArg()
    {
        var script = File.ReadAllText(ScriptPath());
        var match = Regex.Match(script, @"MAX_CPU_COUNT_ARG\s*=\s*""([^""]+)""");
        match.Success.Should().BeTrue("в скрипте есть константа MAX_CPU_COUNT_ARG");
        match.Groups[1].Value.Should().Be(TestRunService.MaxCpuCountArg,
            "команда сборки обязана использовать тот же потолок, что run_tests: голый -maxcpucount перебивает Directory.Build.rsp");
        // Константа реально используется в команде сборки (определение + применение)
        Regex.Matches(script, "MAX_CPU_COUNT_ARG").Count.Should().BeGreaterThanOrEqualTo(2);
    }

    [Fact]
    public void Скрипт_МаркерСобранногоSlnxРавенBuiltSlnxMarker()
    {
        var script = File.ReadAllText(ScriptPath());
        var match = Regex.Match(script, @"BUILT_SLNX_MARKER\s*=\s*""([^""]+)""");
        match.Success.Should().BeTrue("в скрипте есть константа BUILT_SLNX_MARKER");
        match.Groups[1].Value.Should().Be(PregateService.BuiltSlnxMarker,
            "PregateService разбирает маркер именно этим префиксом");
    }
}