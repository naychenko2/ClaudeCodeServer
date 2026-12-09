using System.Diagnostics;
using System.Runtime.Versioning;
using ClaudeHomeServer.Services.Execution;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Изоляция процессов local-среды по памяти: обёртка systemd-run уводит процесс в scope вне
// cgroup прода (инцидент 2026-09-19 — systemd-oomd дважды убил ccs.service целиком).
// Решение «оборачивать или нет» — чистая функция от параметров (ОС, путь к systemd-run),
// поэтому юниты идут на любой ОС. Живой запуск — только Linux с user-шиной, иначе пропуск.
// Коллекция процесс-глобального состояния: тесты правят XDG_RUNTIME_DIR/DBUS_SESSION_BUS_ADDRESS
// и IsolationOptions.Instance.
[Collection(TestCollections.ProcessGlobalState)]
public class LocalProcessRunnerIsolationTests
{
    private const string SystemdRun = "/usr/bin/systemd-run";
    private const string Unit = "ccs-run-test.scope";

    private static ProcessSpec Spec(
        IReadOnlyList<string>? args = null,
        IReadOnlyList<string>? clear = null,
        IReadOnlyDictionary<string, string>? env = null,
        string? raw = null) => new()
        {
            FileName = "dummy",
            Args = args ?? [],
            ClearEnv = clear,
            Env = env,
            RawArguments = raw,
        };

    // IsolationOptions.Instance — процесс-глобальный, его читают и хост-тесты из других коллекций
    // (git init через LocalProcessRunner). Держать подмену весь тест нельзя: чужой Start подхватит
    // наши опции (фейковый systemd-run, который тест потом удаляет — «cannot open …/systemd-run»).
    // Раннер читает опции только внутри Start, поэтому ставим их ровно на этот вызов и всегда
    // возвращаем прежние.
    // bus: user-шина «на бумаге» (XDG/DBUS) тоже ровно на время Start, а не на весь тест
    private static Process StartPinned(IsolationOptions options, ProcessSpec spec, bool bus = false)
    {
        using var _ = bus ? Bus(present: true) : null;
        using var scope = new IsolationOptionsScope(options);
        return LocalProcessRunner.Instance.Start(spec);
    }

    private static IsolationOptions On(string? memHigh = null, string? memMax = null, bool reuse = true) => new()
    {
        Enabled = true,
        BuildNodeReuse = reuse,
        Slice = "ccs-agents.slice",
        MemoryHigh = memHigh,
        MemoryMax = memMax,
    };

    private static (System.Diagnostics.ProcessStartInfo psi, string? reason) Build(
        ProcessSpec spec, IsolationOptions options, bool windows = false, string? systemdRun = SystemdRun,
        SystemdRunProbeResult? probeResult = null) =>
        LocalProcessRunner.BuildStartInfo(spec, options, windows, systemdRun, probeResult, Unit);

    // Юнитам user-шина нужна «на бумаге»: обёртка проверяет только наличие переменных
    private static IDisposable Bus(bool present)
    {
        var xdg = Environment.GetEnvironmentVariable("XDG_RUNTIME_DIR");
        var dbus = Environment.GetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS");
        Environment.SetEnvironmentVariable("XDG_RUNTIME_DIR", present ? "/run/user/1000" : null);
        Environment.SetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS", present ? "unix:path=/run/user/1000/bus" : null);
        return new Restore(() =>
        {
            Environment.SetEnvironmentVariable("XDG_RUNTIME_DIR", xdg);
            Environment.SetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS", dbus);
        });
    }

    private sealed class Restore(Action undo) : IDisposable
    {
        public void Dispose() => undo();
    }

    // psi.Environment — КОПИЯ окружения хоста, поэтому «переменной там нет» проверяемо только
    // при её отсутствии снаружи. А снаружи она как раз бывает: изолированным процессам её
    // ставит этот самый механизм, и тестраннер, запущенный под изоляцией, её наследует —
    // без снятия ассерт проверял бы среду прогона, а не код.
    private static IDisposable NoAmbient(string name) => NoAmbient([name]);

    private static IDisposable NoAmbient(IReadOnlyList<string> names)
    {
        var prev = names.ToDictionary(n => n, Environment.GetEnvironmentVariable);
        foreach (var n in names) Environment.SetEnvironmentVariable(n, null);
        return new Restore(() =>
        {
            foreach (var (n, v) in prev) Environment.SetEnvironmentVariable(n, v);
        });
    }

    // Переменные сборки, которые ставит САМ этот механизм. Прогон ИЗНУТРИ агентского scope
    // (обычный режим работы исполнителей) наследует их от процесса тестов, а раннер ставит
    // свои через TryAdd — унаследованное значение он не перебьёт. Без снятия три теста
    // проверяли бы среду прогона: на CI зелено, у агента красно, и прогону никто не верит.
    private static IDisposable NoAmbientBuildEnv() => NoAmbient([
        "MSBUILDNODEHANDSHAKESALT", "SharedCompilationId", "MSBUILDDISABLENODEREUSE",
        "_MSBUILDTLENABLED", "DOTNET_CLI_USE_MSBUILD_SERVER", "UseSharedCompilation",
    ]);

    [Fact]
    public void Включена_НеWindows_ЗапускИдётЧерезSystemdRun()
    {
        using var _ = Bus(present: true);

        var (psi, reason) = Build(Spec(args: ["--print", "a b"]), On(memHigh: "12G", memMax: "16G"));

        reason.Should().BeNull();
        psi.FileName.Should().Be(SystemdRun);
        psi.ArgumentList.Should().Equal(
            "--user", "--scope", "--quiet", "--collect",
            $"--unit={Unit}",
            "--slice=ccs-agents.slice",
            "--property=MemoryHigh=12G",
            "--property=MemoryMax=16G",
            "--property=ManagedOOMPreference=avoid",
            "--",
            "dummy", "--print", "a b");
    }

    // Ход локальной модели уходит в дочерний slice: его морозит бенч, облачные ходы и служебные
    // запуски остаются в общем (инцидент 21.11 — заморозка общего slice уронила все чаты)
    [Fact]
    public void ЛокальнаяМодель_ВДочернийSlice_ОстальныеВОбщий()
    {
        using var _ = Bus(present: true);

        var local = Build(Spec() with { LocalModel = true }, On()).psi.ArgumentList;
        var cloud = Build(Spec(), On()).psi.ArgumentList;

        local.Should().Contain("--slice=ccs-agents-local.slice").And.NotContain("--slice=ccs-agents.slice");
        cloud.Should().Contain("--slice=ccs-agents.slice").And.NotContain("--slice=ccs-agents-local.slice");
    }

    [Fact]
    public void ЛокальнаяМодель_ОтдельныйSliceВыключен_ОбщийSlice()
    {
        using var _ = Bus(present: true);
        var options = new IsolationOptions { Enabled = true, Slice = "ccs-agents.slice", LocalModelSlice = null };

        Build(Spec() with { LocalModel = true }, options).psi.ArgumentList
            .Should().Contain("--slice=ccs-agents.slice");
    }

    [Theory]
    [InlineData(null, null, "ccs-agents-local.slice")]          // ключей нет — вывод из дефолтного Slice
    [InlineData("my-pool.slice", null, "my-pool-local.slice")]  // вывод из заданного Slice
    [InlineData(null, "bench-free.slice", "bench-free.slice")]  // явное значение
    [InlineData(null, "", null)]                                // явно пусто — отдельного slice нет
    public void LocalModelSlice_ИзКонфига(string? slice, string? localSlice, string? expected)
    {
        var values = new Dictionary<string, string?>();
        if (slice is not null) values["Execution:Isolation:Slice"] = slice;
        if (localSlice is not null) values["Execution:Isolation:LocalModelSlice"] = localSlice;
        var config = new ConfigurationBuilder().AddInMemoryCollection(values).Build();

        IsolationOptions.FromConfig(config).LocalModelSlice.Should().Be(expected);
    }

    [Fact]
    public void Оценка_ЛокальнаяМодель_УчитываетДлинуСвоегоSlice()
    {
        var options = On();
        var cloud = LocalProcessRunner.EstimateCommandLineLength(Spec(), options, SystemdRun);
        var local = LocalProcessRunner.EstimateCommandLineLength(Spec() with { LocalModel = true }, options, SystemdRun);

        local.Should().Be(cloud + "-local".Length);
    }

    // Свойство не наследуется от slice к scope, поэтому ставится в каждый scope — независимо от
    // того, заданы ли пределы памяти (HOST-3).
    [Fact]
    public void ManagedOOMPreference_СтавитсяВсегда_ДажеБезПределовПамяти()
    {
        var args = LocalProcessRunner.WrapperArgs(new IsolationOptions(), Unit).ToList();

        args.Should().Contain("--property=ManagedOOMPreference=avoid");
    }

    // Сборка инструмента (dev build, run_tests) вне scope: узлы MSBuild и компилятор — только
    // свои. Иначе узлы /nodeReuse:true и VBCSCompiler переживали сборку, следующая сборка
    // цеплялась к ним, а «Стоп» гасил их вместе с чужой работой (замечание Киры, этап 4)
    private static ProcessSpec ToolBuild(IReadOnlyDictionary<string, string>? env = null) =>
        Spec(env: env) with { PrivateBuildNodes = true };

    public static TheoryData<string, bool, bool, bool> OutsideScope => new()
    {
        // название, Windows, изоляция включена, user-шина есть
        { "Windows-хост", true, true, true },
        { "изоляция выключена", false, false, true },
        { "fail-open: нет user-шины", false, true, false },
    };

    [Theory]
    [MemberData(nameof(OutsideScope))]
    public void PrivateBuildNodes_ВнеScope_ЗапретыРеюзаИОбщегоКомпилятора(
        string _, bool windows, bool enabled, bool bus)
    {
        using var b = Bus(present: bus);
        var prev = Environment.GetEnvironmentVariable("MSBUILDDISABLENODEREUSE");
        // Унаследованный «0» хоста перебивается: иначе запрет молча не работал бы
        Environment.SetEnvironmentVariable("MSBUILDDISABLENODEREUSE", "0");
        try
        {
            var (psi, reason) = Build(ToolBuild(), enabled ? On() : new IsolationOptions { Enabled = false }, windows);

            reason.Should().NotBeNull("обёртки scope нет");
            psi.Environment["MSBUILDDISABLENODEREUSE"].Should().Be("1");
            psi.Environment["DOTNET_CLI_USE_MSBUILD_SERVER"].Should().Be("0");
            psi.Environment["UseSharedCompilation"].Should().Be("false");
        }
        finally
        {
            Environment.SetEnvironmentVariable("MSBUILDDISABLENODEREUSE", prev);
        }
    }

    [Fact]
    public void PrivateBuildNodes_ВнеScope_ЯвныйSpecEnvСильнее()
    {
        var (psi, _) = Build(ToolBuild(new Dictionary<string, string> { ["UseSharedCompilation"] = "true" }),
            new IsolationOptions { Enabled = false }, windows: true);

        psi.Environment["UseSharedCompilation"].Should().Be("true");
        psi.Environment["MSBUILDDISABLENODEREUSE"].Should().Be("1");
    }

    [Fact]
    public void PrivateBuildNodes_ВнутриScope_РеюзПриватенИНеВыключается()
    {
        using var _ = Bus(present: true);
        using var noAmbient = NoAmbientBuildEnv();

        var (psi, reason) = Build(ToolBuild(), On(reuse: true));

        reason.Should().BeNull();
        psi.Environment.Should().NotContainKey("MSBUILDDISABLENODEREUSE", "инвариант реюза внутри scope");
        psi.Environment.Should().NotContainKey("UseSharedCompilation");
        psi.Environment["MSBUILDNODEHANDSHAKESALT"].Should().Be(Unit);
        psi.Environment["SharedCompilationId"].Should().Be(Unit);
    }

    [Fact]
    public void БезМеткиPrivateBuildNodes_ВнеScope_ОкружениеНеТрогается()
    {
        using var noAmbient = NoAmbientBuildEnv();

        var (psi, _) = Build(Spec(), new IsolationOptions { Enabled = false }, windows: true);

        psi.Environment.Should().NotContainKey("MSBUILDDISABLENODEREUSE");
        psi.Environment.Should().NotContainKey("UseSharedCompilation");
    }

    [Fact]
    public void ПределыПамятиНеЗаданы_СвойстваНеСтавятся()
    {
        using var _ = Bus(present: true);

        var (psi, _) = Build(Spec(), On());

        psi.ArgumentList.Should().NotContain(a => a.StartsWith("--property=Memory"));
        psi.ArgumentList.Should().ContainInOrder("--slice=ccs-agents.slice", "--", "dummy");
    }

    [Fact]
    public void Выключена_ЗапускКакРаньше()
    {
        using var _ = Bus(present: true);
        using var noAmbient = NoAmbientBuildEnv();

        var (psi, reason) = Build(Spec(args: ["--print"]), new IsolationOptions { Enabled = false });

        reason.Should().Be("no-isolation");
        psi.FileName.Should().Be("dummy");
        psi.ArgumentList.Should().Equal("--print");
        psi.Environment.Should().NotContainKey("MSBUILDDISABLENODEREUSE");
        psi.Environment.Should().NotContainKey("MSBUILDNODEHANDSHAKESALT");
    }

    [Fact]
    public void Windows_ЗапускКакРаньше()
    {
        using var _ = Bus(present: true);

        var (psi, reason) = Build(Spec(args: ["--print"]), On(), windows: true);

        reason.Should().Be("no-isolation");
        psi.FileName.Should().Be("dummy");
        psi.ArgumentList.Should().Equal("--print");
    }

    [Fact]
    public void SystemdRunНеНайден_FailOpen()
    {
        using var _ = Bus(present: true);

        var (psi, reason) = Build(Spec(args: ["--print"]), On(), systemdRun: null);

        reason.Should().Contain("systemd-run");
        psi.FileName.Should().Be("dummy");
        psi.ArgumentList.Should().Equal("--print");
    }

    [Fact]
    public void НетUserШины_FailOpen()
    {
        using var _ = Bus(present: false);

        var (psi, reason) = Build(Spec(args: ["--print"]), On());

        reason.Should().Contain("user-шины");
        psi.FileName.Should().Be("dummy");
        psi.ArgumentList.Should().Equal("--print");
    }

    [Fact]
    public void RawArguments_FailOpen()
    {
        using var _ = Bus(present: true);

        var (psi, reason) = Build(Spec(raw: "/s /c \"echo hi\""), On());

        reason.Should().Contain("RawArguments");
        psi.FileName.Should().Be("dummy");
        psi.Arguments.Should().Be("/s /c \"echo hi\"");
        psi.ArgumentList.Should().BeEmpty();
    }

    // Проба systemd-run: systemd-run в PATH и user-шина на месте, но обёртка разрешена —
    // её применяем (проба прошла → reason null, FileName = systemd-run).
    [Fact]
    public void ПробаOk_ОбёрткаПрименена()
    {
        using var _ = Bus(present: true);

        var (psi, reason) = Build(Spec(args: ["--print", "a"]), On(),
            probeResult: new SystemdRunProbeResult(true));

        reason.Should().BeNull();
        psi.FileName.Should().Be(SystemdRun);
        psi.ArgumentList.Should().ContainInOrder("--", "dummy", "--print", "a");
    }

    // Проба systemd-run не прошла (ненулевой код/таймаут/исключение) — fail-open:
    // обёртка НЕ применяется, процесс запускается напрямую, и есть причина для warning.
    [Fact]
    public void ПробаУпала_ОбёрткиНет_ЕстьПричина()
    {
        using var _ = Bus(present: true);

        const string failReason = "проба systemd-run завершилась с кодом 1";
        var (psi, reason) = Build(Spec(args: ["--print"]), On(),
            probeResult: new SystemdRunProbeResult(false, failReason));

        reason.Should().Be(failReason);
        psi.FileName.Should().Be("dummy");
        psi.ArgumentList.Should().Equal("--print");
    }

    // Проба выполняется ОДИН раз за процесс (лениво, результат кэшируется, потокобезопасно):
    // N вызовов ProbeOnce при N запусках — ровно 1 обращение к шву, остальные — из кэша.
    [Fact]
    public void ПробаOnce_ОдинВызовНаНесколькоЗапусков()
    {
        var prevProbe = LocalProcessRunner.Probe;
        var calls = 0;
        LocalProcessRunner.Probe = (path, args, cmd, ms) =>
        {
            calls++;
            return new SystemdRunProbeResult(true);
        };
        try
        {
            LocalProcessRunner.ResetProbeForTests();
            var options = On();
            for (var i = 0; i < 5; i++)
            {
                var r = LocalProcessRunner.ProbeOnce(options, SystemdRun);
                r!.Ok.Should().BeTrue("кэшированный результат пробы стабилен");
            }
            calls.Should().Be(1, "проба повторяется только при пустом кэше");
        }
        finally
        {
            LocalProcessRunner.Probe = prevProbe;
            LocalProcessRunner.ResetProbeForTests();
        }
    }

    // Проба не нужна, когда обёртки всё равно не будет: изоляция выключена или systemd-run
    // не найден — ProbeOnce не ходит в шов (null), чтобы тесты не зависели от настоящего systemd.
    [Fact]
    public void ПробаOnce_НеНужна_КогдаОбёрткиВсёРавноНеБудет()
    {
        var prevProbe = LocalProcessRunner.Probe;
        var calls = 0;
        LocalProcessRunner.Probe = (path, args, cmd, ms) => { calls++; return new SystemdRunProbeResult(true); };
        try
        {
            LocalProcessRunner.ResetProbeForTests();
            LocalProcessRunner.ProbeOnce(new IsolationOptions { Enabled = false }, SystemdRun).Should().BeNull();
            LocalProcessRunner.ProbeOnce(On(), systemdRunPath: null).Should().BeNull();
            calls.Should().Be(0, "проба не выполняется, если обёртки всё равно не будет");
        }
        finally
        {
            LocalProcessRunner.Probe = prevProbe;
            LocalProcessRunner.ResetProbeForTests();
        }
    }

    [Fact]
    public void РеюзВыключен_ЗапретыMsbuildДобавляютсяИНеПеребиваютЯвные()
    {
        using var _ = Bus(present: true);
        using var noAmbient = NoAmbientBuildEnv();

        var (psi, _) = Build(
            Spec(env: new Dictionary<string, string> { ["UseSharedCompilation"] = "true" }),
            On(reuse: false));

        psi.Environment["MSBUILDDISABLENODEREUSE"].Should().Be("1");
        psi.Environment["DOTNET_CLI_USE_MSBUILD_SERVER"].Should().Be("0");
        psi.Environment["UseSharedCompilation"].Should().Be("true", "явный spec.Env сильнее дефолта изоляции");
        psi.Environment.Should().NotContainKey("MSBUILDNODEHANDSHAKESALT");
    }

    [Fact]
    public void Реюз_УзлыСборкиСолятсяИменемScope()
    {
        using var _ = Bus(present: true);
        using var noAmbient = NoAmbientBuildEnv();

        var (psi, _) = Build(Spec(), On());

        // Соль рукопожатия и труба компилятора — имя юнита: узлы приватны scope, и остановка
        // чужого scope не роняет идущую сборку соседнего хода
        psi.Environment["MSBUILDNODEHANDSHAKESALT"].Should().Be(Unit);
        psi.Environment["SharedCompilationId"].Should().Be(Unit);
        psi.Environment.Should().NotContainKey("MSBUILDDISABLENODEREUSE");
        psi.Environment.Should().NotContainKey("DOTNET_CLI_USE_MSBUILD_SERVER");
        psi.Environment.Should().NotContainKey("UseSharedCompilation");
    }

    [Fact]
    public void Реюз_УнаследованныеЗапретыСнимаются_ЯвныеОстаются()
    {
        using var _ = Bus(present: true);
        // Бэкенд, запущенный из хода агента, наследует запреты прежнего режима
        var prevReuse = Environment.GetEnvironmentVariable("MSBUILDDISABLENODEREUSE");
        var prevShared = Environment.GetEnvironmentVariable("UseSharedCompilation");
        Environment.SetEnvironmentVariable("MSBUILDDISABLENODEREUSE", "1");
        Environment.SetEnvironmentVariable("UseSharedCompilation", "false");
        try
        {
            var (psi, _) = Build(
                Spec(env: new Dictionary<string, string> { ["UseSharedCompilation"] = "false" }),
                On());

            psi.Environment.Should().NotContainKey("MSBUILDDISABLENODEREUSE", "унаследованный запрет молча выключил бы реюз");
            psi.Environment["UseSharedCompilation"].Should().Be("false", "явный spec.Env сильнее режима");
        }
        finally
        {
            Environment.SetEnvironmentVariable("MSBUILDDISABLENODEREUSE", prevReuse);
            Environment.SetEnvironmentVariable("UseSharedCompilation", prevShared);
        }
    }

    // Запрет MemoryHigh держался на одной строке документации — а такой запрет не держится:
    // значение возвращается в конфиг при первом же «кажется, сборка ест память». Под
    // systemd-oomd дроссель сам становится источником PSI-давления и убивает scope агента
    // целиком (разбор 2026-09-22), поэтому заполненный ключ обязан ругаться вслух.
    [Fact]
    public void MemoryHighВКонфиге_РугаетсяВStderr()
    {
        var prev = Console.Error;
        var sink = new StringWriter();
        Console.SetError(sink);
        try
        {
            var filled = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Execution:Isolation:Enabled"] = "true",
                ["Execution:Isolation:MemoryHigh"] = "12G",
            }).Build();

            var options = IsolationOptions.FromConfig(filled);

            options.MemoryHigh.Should().Be("12G", "конфиг читается как есть — предупреждение, а не подмена");
            sink.ToString().Should().Contain("MemoryHigh")
                .And.Contain("oomd", "человеку нужна причина, иначе он вернёт значение обратно");

            var empty = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Execution:Isolation:MemoryHigh"] = "",
            }).Build();
            var before = sink.ToString().Length;
            IsolationOptions.FromConfig(empty);
            sink.ToString().Length.Should().Be(before, "пустой ключ — штатное состояние, ругаться не на что");
        }
        finally
        {
            Console.SetError(prev);
        }
    }

    [Fact]
    public void ИмяScope_УникальноНаЗапуск()
    {
        using var _ = Bus(present: true);

        var (a, _) = LocalProcessRunner.BuildStartInfo(Spec(), On(), false, SystemdRun);
        var (b, _) = LocalProcessRunner.BuildStartInfo(Spec(), On(), false, SystemdRun);

        var unitA = a.ArgumentList.Single(x => x.StartsWith("--unit="));
        var unitB = b.ArgumentList.Single(x => x.StartsWith("--unit="));
        // ccs-run-<pid бэкенда в hex>-<guid>: отпечаток владельца нужен сторожу сирот
        unitA.Should().MatchRegex($"^--unit=ccs-run-{Environment.ProcessId:x8}-[0-9a-f]{{32}}\\.scope$");
        unitA.Should().NotBe(unitB);
        unitA.Length.Should().Be(("--unit=" + LocalProcessRunner.ScopeUnitPlaceholder).Length,
            "оценка длины командной строки считает имя заглушкой той же длины");
    }

    [Fact]
    public void ClearEnvИEnv_ПрименяютсяКОкружениюОбёртки()
    {
        using var _ = Bus(present: true);
        Environment.SetEnvironmentVariable("ANTHROPIC_BASE_URL", "https://чужой");
        try
        {
            var (psi, reason) = Build(
                Spec(clear: ["ANTHROPIC_BASE_URL"],
                     env: new Dictionary<string, string> { ["CLAUDE_CONFIG_DIR"] = "/профиль" }),
                On());

            reason.Should().BeNull();
            psi.Environment.Should().NotContainKey("ANTHROPIC_BASE_URL");
            psi.Environment["CLAUDE_CONFIG_DIR"].Should().Be("/профиль");
        }
        finally
        {
            Environment.SetEnvironmentVariable("ANTHROPIC_BASE_URL", null);
        }
    }

    [Fact]
    public void Оценка_РастётРовноНаОбвязкуSystemdRun()
    {
        var spec = Spec(args: ["--print", "длинный промпт"]);
        var options = On(memHigh: "12G", memMax: "16G");

        var plain = LocalProcessRunner.EstimateCommandLineLength(spec, options, systemdRun: null);
        var wrapped = LocalProcessRunner.EstimateCommandLineLength(spec, options, SystemdRun);

        // FileName становится systemd-run, exe уезжает в аргументы, добавляются флаги обёртки
        var expectedDelta = SystemdRun.Length
            + LocalProcessRunner.WrapperArgs(options).Sum(CmdlineEstimate.ArgCost)
            + CmdlineEstimate.ArgCost("dummy") - "dummy".Length;
        (wrapped - plain).Should().Be(expectedDelta);
        wrapped.Should().BeGreaterThan(plain);
    }

    [Fact]
    public void Оценка_НеМеньшеРеальнойКоманднойСтроки()
    {
        // Верхняя граница: сравниваем с реальной командной строкой ПОСЛЕ экранирования .NET
        // (PasteArguments): FileName — с кавычками, если в нём есть пробел/таб/" (а при
        // экранировании \ перед " удваиваются — и в конце аргумента тоже); каждый аргумент
        // — с кавычками, если содержит пробел/таб/", и с \→\\" перед каждой ".
        // Нижний счёт (без кавычек и удвоений) тест проходил тривиально.
        using var _ = Bus(present: true);
        var spec = Spec(args: ["--print", "с пробелом", "кавычка\"внутри", "\\x\\"]);
        var options = On(memHigh: "12G", memMax: "16G");

        var (psi, _) = Build(spec, options);
        var actual = Escape(psi.FileName).Length;
        foreach (var a in psi.ArgumentList) actual += Escape(a).Length;

        LocalProcessRunner.EstimateCommandLineLength(spec, options, SystemdRun)
            .Should().BeGreaterThanOrEqualTo(actual);

        // Имитация PasteArguments: " → \", затем \ → \\ (два прохода, порядок удвоений),
        // обрамляющие кавычки, если в аргументе есть пробел/таб/".
        static string Escape(string s)
        {
            if (!s.Any(c => c is ' ' or '\t' or '"')) return s;
            var sb = new System.Text.StringBuilder();
            foreach (var c in s) sb.Append(c == '"' ? "\\\"" : c);
            foreach (var c in s) if (c == '\\') sb.Append('\\');
            return $"\"{sb}\"";
        }
    }

    [Fact]
    public void Оценка_ВыключенаИзоляция_БезОбвязки()
    {
        var spec = Spec(args: ["--print"]);

        LocalProcessRunner.EstimateCommandLineLength(spec, new IsolationOptions { Enabled = false }, SystemdRun)
            .Should().Be("dummy".Length + CmdlineEstimate.ArgCost("--print"));
    }

    // --- Before=<юнит сервера>: порядок остановки scope при выключении (инцидент 20.10 15:33) ---
    // При выключении МАШИНЫ менеджер пользователя systemd останавливает ccs.service и scope-юниты
    // CLI одной транзакцией БЕЗ порядка: CLI раньше сервера получал SIGTERM, присылал
    // result{subtype:error} и чат уходил в Error, а не оставался Working для авто-продолжения.
    // Before=<юнит> ставит scope ПОСЛЕ сервера, и путь сводится к штатной остановке.

    [Fact]
    public void Before_ЮнитОпределён_СвойствоСтавится()
    {
        var options = new IsolationOptions { StopAfterUnit = "ccs.service" };

        var args = LocalProcessRunner.WrapperArgs(options, Unit).ToList();

        args.Should().Contain("--property=Before=ccs.service",
            "scope обязан гаситься ПОСЛЕ сервера, иначе CLI раньше сервера получает SIGTERM");
    }

    [Fact]
    public void Before_ЮнитНеОпределён_СвойстваНет()
    {
        var options = new IsolationOptions(); // StopAfterUnit = null (dev-стенд, Windows)

        var args = LocalProcessRunner.WrapperArgs(options, Unit).ToList();

        args.Should().NotContain(a => a.StartsWith("--property=Before="),
            "без юнита сервера свойство Before= не ставится — порядок не задан, как раньше");
    }

    // Разбор /proc/self/cgroup — чистая функция от содержимого (тестам настоящий /proc не нужен).
    // cgroup v2 — одна строка «0::/path»; cgroup v1 — несколько строк «N:subsys:/path»,
    // релевантна иерархия name=systemd. Последний сегмент — юнит, только если это валидное
    // имя *.service (LooksLikeServiceUnit): scope, пусто, не суффикс, пробел в имени — null.
    [Theory]
    [InlineData("0::/user.slice/user-1000.slice/user@1000.service/app.slice/ccs.service", "ccs.service")]
    [InlineData("0::/user.slice/user-1000.slice/user@1000.service/app.slice/ccs-run-1a2b3c4d-0.scope", null)]
    [InlineData("", null)]
    [InlineData("0:name=systemd:/user.slice/user-1000.slice/user@1000.service/app.slice/ccs.service\n11:cpuset:/\n10:cpu,cpuacct:/", "ccs.service")]
    // Сомнительные имена: пробел в имени и сегмент без суффикса .service — null
    [InlineData("0::/user.slice/user-1000.slice/user@1000.service/app.slice/bad name.service", null)]
    [InlineData("0::/user.slice/user-1000.slice/user@1000.service/app.slice/ccs", null)]
    public void ParseServerUnit_РазбираетЮнитИлиNull(string content, string? expected)
    {
        IsolationOptions.ParseServerUnit(content).Should().Be(expected);
    }

    // Ключ Execution:Isolation:StopAfterUnit: явное значение сильнее автоопределения, но
    // обязано быть похожим на имя юнита — сомнительное (пробел, нет суффикса .service) —
    // null: лучше не ставить Before=, чем провалить пробу systemd-run и, с ней, всю
    // обёртку scope (fail-open). @ в имени допустим (user@1000.service — живой пример).
    [Theory]
    [InlineData("ccs.service", "ccs.service")]
    [InlineData("user@1000.service", "user@1000.service")]
    [InlineData("bad name.service", null)]
    [InlineData("ccs", null)]
    public void StopAfterUnit_ИзКонфига_СомнительноеЗначениеNull(string value, string? expected)
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Execution:Isolation:StopAfterUnit"] = value,
        }).Build();

        IsolationOptions.FromConfig(config).StopAfterUnit.Should().Be(expected,
            "сомнительное значение конфига — null: свойство Before= не ставится");
    }

    [Fact]
    public void FindSystemdRun_ИщетПоPath()
    {
        var root = Path.Combine(Path.GetTempPath(), "lpr_iso_" + Guid.NewGuid().ToString("N")[..8]);
        var empty = Path.Combine(root, "empty");
        var bin = Path.Combine(root, "bin");
        Directory.CreateDirectory(empty);
        Directory.CreateDirectory(bin);
        try
        {
            var expected = Path.Combine(bin, "systemd-run");
            File.WriteAllText(expected, "");

            LocalProcessRunner.FindSystemdRun(empty + Path.PathSeparator + bin).Should().Be(expected);
            LocalProcessRunner.FindSystemdRun(empty).Should().BeNull();
            LocalProcessRunner.FindSystemdRun(null).Should().BeNull();
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { /* best-effort */ }
        }
    }

    [Fact]
    public void ResolveSystemdRunPath_ЯвныйПутьИзКонфигаПобеждает()
    {
        LocalProcessRunner.ResolveSystemdRunPath(new IsolationOptions { SystemdRunPath = "/opt/systemd-run" })
            .Should().Be("/opt/systemd-run");
    }

    // Реестр процессов: при Track=true Register запоминает имя ИМЕННО того процесса,
    // что .NET видит после Start — под обёрткой это «systemd-run» (кэш .NET до её exec).
    // Matches теперь сверяет время старта (exec не меняет start_time), и запись переживает
    // смену имени на «sleep»: PruneDead её не вычёркивает, PID-файл полон, KillAll
    // graceful-shutdown доходит до процесса.
    // Раннер здесь не вызывается (процесс поднимается напрямую через System.Diagnostics.Process),
    // поэтому ни IsolationOptions.Instance, ни XDG/DBUS тест не публикует: окно гонки с чужими
    // Start ни к чему.
    [Fact]
    public async Task Start_Linux_РеестрУдерживаетОбёрнутыйПроцесс()
    {
        if (!OperatingSystem.IsLinux()) return;
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("XDG_RUNTIME_DIR"))
            && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS"))) return;
        if (LocalProcessRunner.FindSystemdRun(Environment.GetEnvironmentVariable("PATH")) is null) return;

        var process = new System.Diagnostics.Process { StartInfo = new()
        {
            FileName = "sh",
            ArgumentList = { "-c", "exec sleep 30" },
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        }};
        process.Start();
        var pid = process.Id;
        // Запись с именем обёртки: в реальном Register это «systemd-run» (кэш .NET до exec)
        ProcessRegistry.TrackForTests(new ProcessRegistry.TrackedProcess(pid, "systemd-run", process.StartTime));
        try
        {
            // Ждём exec опросом, а не фиксированной паузой: под нагрузкой он запаздывает
            var deadline = DateTime.UtcNow.AddSeconds(30);
            while (LiveName(pid) != "sleep" && DateTime.UtcNow < deadline)
                await Task.Delay(100);
            LiveName(pid).Should().Be("sleep", "к моменту PruneDead обёртка уже exec-нулась");
            ProcessRegistry.PruneDead();
            ProcessRegistry.IsTracked(pid).Should().BeTrue(
                "реестр не должен вычёркивать живой обёрнутый процесс (Matches — по времени старта, не имени)");
        }
        finally
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            ProcessRegistry.Unregister(process);
            process.Dispose();
        }

        static string? LiveName(int pid)
        {
            try
            {
                using var p = System.Diagnostics.Process.GetProcessById(pid);
                return p.ProcessName;
            }
            catch (ArgumentException) { return null; }
        }
    }

    // Живой запуск: процесс в заданном slice, stdout читается, Kill его завершает.
    // Только Linux с user-шиной и systemd-run — иначе пропуск, а не падение (CI, контейнер).
    [Fact]
    public async Task Start_Linux_ПроцессВSliceВнеСервиса()
    {
        if (!OperatingSystem.IsLinux()) return;
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("XDG_RUNTIME_DIR"))
            && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS"))) return;
        if (LocalProcessRunner.FindSystemdRun(Environment.GetEnvironmentVariable("PATH")) is null) return;

        const string slice = "ccs-isotest.slice";
        var process = StartPinned(new IsolationOptions { Enabled = true, Slice = slice, MemoryMax = "256M" }, new ProcessSpec
        {
            FileName = "sh",
            Args = ["-c", "echo изоляция-ок; exec sleep 30"],
            RedirectStdin = false,
            Track = false,
        });
        try
        {
            var line = await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10));
            line.Should().Be("изоляция-ок");

            // Строка вывода пришла от команды — значит, systemd-run уже переложил процесс в scope
            var cgroup = await File.ReadAllTextAsync($"/proc/{process.Id}/cgroup");
            cgroup.Should().Contain(slice).And.Contain(".scope");

            LocalProcessRunner.Instance.Kill(process);
            await Task.WhenAny(process.WaitForExitAsync(), Task.Delay(TimeSpan.FromSeconds(10)));
            process.HasExited.Should().BeTrue("Kill обязан завершить процесс в scope");
        }
        finally
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            process.Dispose();
        }
    }
    // Поддельный systemd-run: отбрасывает флаги обёртки до «--» и exec-ает команду.
    // Файл аргументов — по PID: exec сохраняет PID, так что это PID нашего процесса. Раннер
    // глобальный, и процессы параллельных тестов других коллекций тоже проходят через фейк.
    // Скрипт для /bin/sh и режим файла Unix — хелпер только для не-Windows, вызывающие гейтят.
    [UnsupportedOSPlatform("windows")]
    private static (string Dir, string Fake) FakeSystemdRun()
    {
        var dir = Path.Combine(Path.GetTempPath(), "lpr_stop_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var fake = Path.Combine(dir, "systemd-run");
        File.WriteAllText(fake, $$"""
            #!/bin/sh
            printf '%s\n' "$@" > '{{dir}}/args-'$$'.txt'
            while [ "$1" != "--" ]; do shift; done
            shift
            exec "$@"
            """.Replace("\r\n", "\n"));
        File.SetUnixFileMode(fake, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        return (dir, fake);
    }

    private static string UnitOf(string dir, int pid) =>
        File.ReadAllLines(Path.Combine(dir, $"args-{pid}.txt"))
            .Single(a => a.StartsWith("--unit="))["--unit=".Length..];

    // Гашение scope по выходу процесса — через шов StopScope и поддельный systemd-run
    // (скрипт отбрасывает флаги обёртки до «--» и exec-ает команду): реальный systemd не
    // нужен, поэтому тест идёт на любом Linux, включая CI. Проверяем: стоп ровно один раз
    // и ровно с тем юнитом, что ушёл обёртке в --unit.
    [Fact]
    public async Task Start_ПоВыходуПроцесса_ScopeГаситсяРовноОдинРаз()
    {
        if (OperatingSystem.IsWindows()) return;

        var (dir, fake) = FakeSystemdRun();

        var prevStop = LocalProcessRunner.StopScope;
        var calls = new List<(string Systemctl, string Unit)>();
        var stopped = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        string? ourUnit = null;
        LocalProcessRunner.StopScope = (systemctl, unit) =>
        {
            lock (calls)
            {
                calls.Add((systemctl, unit));
                if (unit == ourUnit) stopped.TrySetResult();
            }
        };
        try
        {
            using var process = StartPinned(new IsolationOptions { Enabled = true, SystemdRunPath = fake }, new ProcessSpec
            {
                FileName = "sh",
                Args = ["-c", "echo готово"],
                RedirectStdin = false,
                Track = false,
            }, bus: true);
            (await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)))
                .Should().Be("готово");
            var unit = UnitOf(dir, process.Id);
            lock (calls)
            {
                ourUnit = unit;
                if (calls.Any(c => c.Unit == ourUnit)) stopped.TrySetResult();
            }
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
            (await Task.WhenAny(stopped.Task, Task.Delay(TimeSpan.FromSeconds(10))))
                .Should().Be(stopped.Task, "по выходу обёрнутого процесса scope обязан гаситься");
            // Второго вызова быть не должно: даём фону шанс ошибиться
            await Task.Delay(300);

            lock (calls)
            {
                var ours = calls.Where(c => c.Unit == ourUnit).ToList();
                ours.Should().ContainSingle("scope гасится ровно один раз и ровно тем именем, что ушло в --unit");
                ours[0].Systemctl.Should().Be("systemctl", "рядом с поддельным systemd-run systemctl нет — берётся из PATH");
            }
        }
        finally
        {
            LocalProcessRunner.StopScope = prevStop;
            try { Directory.Delete(dir, recursive: true); } catch { /* best-effort */ }
        }
    }

    [Fact]
    public async Task Start_ИзоляцияВыключена_ScopeНеГасится()
    {
        if (OperatingSystem.IsWindows()) return;

        var prevStop = LocalProcessRunner.StopScope;
        var calls = 0;
        LocalProcessRunner.StopScope = (_, _) => Interlocked.Increment(ref calls);
        try
        {
            using var process = StartPinned(new IsolationOptions { Enabled = false }, new ProcessSpec
            {
                FileName = "sh",
                Args = ["-c", "true"],
                RedirectStdin = false,
                Track = false,
            });
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
            await Task.Delay(300);
            calls.Should().Be(0);
        }
        finally
        {
            LocalProcessRunner.StopScope = prevStop;
        }
    }

    // Регрессия флаки Start_ИзоляцияВыключена_ScopeНеГасится: процесс запущен при одном шве,
    // выходит при другом. Гашение обязано уйти шву момента запуска — иначе запоздавший стоп
    // процесса из предыдущего теста попадает в счётчик следующего, подменившего шов.
    [Fact]
    public async Task Start_ГашениеУходитШвуМоментаЗапуска()
    {
        if (OperatingSystem.IsWindows()) return;

        var (dir, fake) = FakeSystemdRun();
        var prevStop = LocalProcessRunner.StopScope;
        var atStart = new List<string>();
        var atExit = new List<string>();
        var stoppedAtStart = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        string? ourUnit = null;
        LocalProcessRunner.StopScope = (_, unit) =>
        {
            lock (atStart)
            {
                atStart.Add(unit);
                if (unit == ourUnit) stoppedAtStart.TrySetResult();
            }
        };
        try
        {
            // Оболочка ждёт stdin: выход наступает только после подмены шва
            using var process = StartPinned(new IsolationOptions { Enabled = true, SystemdRunPath = fake }, new ProcessSpec
            {
                FileName = "sh",
                Args = ["-c", "echo готово; read _"],
                Track = false,
            }, bus: true);
            (await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)))
                .Should().Be("готово");
            var unit = UnitOf(dir, process.Id);
            lock (atStart)
            {
                ourUnit = unit;
                if (atStart.Contains(unit)) stoppedAtStart.TrySetResult();
            }

            LocalProcessRunner.StopScope = (_, u) => { lock (atExit) atExit.Add(u); };
            process.StandardInput.Close();
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));

            (await Task.WhenAny(stoppedAtStart.Task, Task.Delay(TimeSpan.FromSeconds(10))))
                .Should().Be(stoppedAtStart.Task, "scope гасит шов, действовавший при запуске процесса");
            lock (atExit) atExit.Should().NotContain(ourUnit, "подменивший шов позже не видит чужих процессов");
        }
        finally
        {
            LocalProcessRunner.StopScope = prevStop;
            try { Directory.Delete(dir, recursive: true); } catch { /* best-effort */ }
        }
    }

    // Живой systemd: процесс оставляет в своём scope фоновый хвост (как узлы MSBuild после
    // сборки) и выходит. Остановка scope обязана добить хвост и не дать в scope остаться
    // ничему живому. Только Linux с user-шиной и systemd-run — иначе пропуск.
    //
    // Инвариант продукта — «в slice не остаётся живых процессов», а НЕ «systemd успел
    // выгрузить юнит». Первая редакция теста сторожила второе и падала на холодной
    // user-шине (1 прогон из 3, ревью 879ea3a9): хвост уже мёртв, cgroup пуст, а юнит через
    // 30 с всё ещё «deactivating/stop-sigterm» — systemd добирает собственный TimeoutStopSec.
    // Поэтому deactivating при пустой cgroup считается успехом, а потолок поднят до 90 с.
    [Fact]
    public async Task Start_Linux_ХвостВScopeГибнетПослеВыхода()
    {
        if (!OperatingSystem.IsLinux()) return;
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("XDG_RUNTIME_DIR"))
            && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS"))) return;
        if (LocalProcessRunner.FindSystemdRun(Environment.GetEnvironmentVariable("PATH")) is null) return;

        const string slice = "ccs-isotest.slice";
        using var process = StartPinned(new IsolationOptions { Enabled = true, Slice = slice, MemoryMax = "256M" }, new ProcessSpec
        {
            FileName = "sh",
            // Хвост отвязан от наших труб, иначе чтение stdout ждало бы и его. Выход
            // оболочки держим на stdin: по выходу раннер гасит scope, и хвост погибает
            // раньше, чем тест успевает прочесть его cgroup (плавающий DirectoryNotFound на CI)
            Args = ["-c", "sleep 300 </dev/null >/dev/null 2>&1 & echo $!; read _"],
            Track = false,
        });
        var tailPid = int.Parse((await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)))!);
        // Оболочка ждёт stdin — scope жив, хвост в нём тоже: cgroup читается без гонки
        var cgroupLine = (await File.ReadAllTextAsync($"/proc/{tailPid}/cgroup")).Trim();
        var unit = cgroupLine.Split('/').Last();
        unit.Should().StartWith("ccs-run-").And.EndWith(".scope");
        // Путь cgroup сохраняем сразу: после гашения читать его будет неоткуда
        var cgroupDir = "/sys/fs/cgroup" + cgroupLine[(cgroupLine.IndexOf("::", StringComparison.Ordinal) + 2)..];
        process.StandardInput.Close();
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));

        // Остановка асинхронная (stop --no-block), а под нагрузкой SIGTERM и уборка
        // занимают секунды. Ждём именно инвариант: хвост мёртв и в cgroup никого нет
        var deadline = DateTime.UtcNow.AddSeconds(90);
        while ((Directory.Exists($"/proc/{tailPid}") || AliveInScope(cgroupDir) is not 0)
               && DateTime.UtcNow < deadline)
            await Task.Delay(100);
        Directory.Exists($"/proc/{tailPid}").Should().BeFalse("остановка scope добивает хвост");
        AliveInScope(cgroupDir).Should().Be(0, "в scope не осталось живых процессов");

        // И новые там не заводятся: узлы сборки не должны перезапускаться в мёртвом scope
        await Task.Delay(1000);
        AliveInScope(cgroupDir).Should().Be(0, "в погашенном scope не появляются новые процессы");

        // Состояние юнита — вторично: --collect выгрузит его сам, но собственный
        // TimeoutStopSec systemd досчитывает уже после опустевшей cgroup
        var state = await UnitStateAsync(unit);
        IsAcceptable(state).Should().BeTrue(
            $"юнит остановлен, останавливается или уже выгружен; состояние: {state}");

        // Сколько процессов в cgroup scope. Каталога нет — systemd его уже собрал, это ноль.
        static int AliveInScope(string cgroupDir)
        {
            try
            {
                return File.ReadAllLines(Path.Combine(cgroupDir, "cgroup.procs"))
                    .Count(l => !string.IsNullOrWhiteSpace(l));
            }
            catch (DirectoryNotFoundException) { return 0; }
            catch (FileNotFoundException) { return 0; }
        }

        // Выгружен (not-found), остановлен (inactive/failed — --collect соберёт и его) либо
        // ещё досчитывает свой TimeoutStopSec над пустой cgroup (deactivating): для продукта
        // это один и тот же исход — живых процессов в slice не осталось
        static bool IsAcceptable(string state) =>
            state.Contains("LoadState=not-found")
            || state.Contains("ActiveState=inactive")
            || state.Contains("ActiveState=failed")
            || state.Contains("ActiveState=deactivating");

        static async Task<string> UnitStateAsync(string unit)
        {
            using var show = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("systemctl")
            {
                ArgumentList = { "--user", "show", unit, "-p", "LoadState,ActiveState,SubState" },
                RedirectStandardOutput = true,
            })!;
            var text = await show.StandardOutput.ReadToEndAsync();
            await show.WaitForExitAsync();
            return text.Replace('\n', ' ').Trim();
        }
    }

    // --- Fail-closed по замороженному slice (окна бенча tb21, инцидент 21.11) ---
    // Пока срез заморожен, systemd не создаёт в нём scope («Cannot start frozen unit»,
    // -EDEADLK). Раннер отказывает изолированный запуск до process.Start() с названным
    // Reason — и не кэширует отказ как приговор обёртке: после оттаивания запуск
    // проходит снова (StartВоВремяЗаморозки_ПробаНеКэшируется).

    private static IDisposable SliceFrozenSeam(Func<string, bool> check)
    {
        var prev = LocalProcessRunner.SliceIsFrozen;
        LocalProcessRunner.SliceIsFrozen = check;
        return new Restore(() => LocalProcessRunner.SliceIsFrozen = prev);
    }

    // Стаб пробы + сброс кэша на входе и выходе: тест не оставляет чужому прогону
    // ни стаба, ни результата.
    private static IDisposable ProbeSeam(SystemdRunProbe probe)
    {
        var prev = LocalProcessRunner.Probe;
        LocalProcessRunner.Probe = probe;
        LocalProcessRunner.ResetProbeForTests();
        return new Restore(() =>
        {
            LocalProcessRunner.Probe = prev;
            LocalProcessRunner.ResetProbeForTests();
        });
    }

    private static ProcessSpec Sh(string command) => new()
    {
        FileName = "sh",
        Args = ["-c", command],
        RedirectStdin = false,
        Track = false,
    };

    // Гонка: прямая проверка не увидела заморозку, а проба в неё попала. Frozen-отказ
    // пробы — не приговор обёртке: первый запуск отказан (не fail-open), второй пробует
    // заново и проходит; успешная проба кэшируется — третьего обращения к шву нет.
    //
    // Живые Start — через StartPinned, не через подмену на весь тест (дефект 45966667):
    // в полном прогоне тест краснел с «No exception was thrown» — чужой WebApplicationFactory
    // (хост-классы параллельны этой коллекции, см. TestCollectionDefinitions) писал
    // IsolationOptions.Instance = Enabled=false между публикацией наших опций и Start,
    // и первый запуск файл-оупенил без обёртки (тот же доказанный случай —
    // VideoAssembleIsolationTests.cs:198-204). Окно ProbeSeam остаётся: при чужих
    // Enabled=false ProbeOnce не доходит до шва (LocalProcessRunner.cs:637), поэтому
    // наш стаб в окне не зовёт никто, а кэш после сброса пуст до первого Start.
    [Fact]
    public void StartВоВремяЗаморозки_ПробаНеКэшируется()
    {
        if (OperatingSystem.IsWindows()) return;

        var (dir, fake) = FakeSystemdRun();
        var calls = 0;
        var prevStop = LocalProcessRunner.StopScope;
        LocalProcessRunner.StopScope = (_, _) => { };
        try
        {
            var options = new IsolationOptions { Enabled = true, SystemdRunPath = fake };
            using var frozen = SliceFrozenSeam(_ => false);
            using var probe = ProbeSeam((path, args, cmd, ms) =>
            {
                calls++;
                // Реальный stderr frozen-системд (проверено на хосте, systemd 259.9):
                // «Cannot perform operation on frozen unit …»
                return calls == 1
                    ? new SystemdRunProbeResult(false,
                        "проба systemd-run завершилась с кодом 1: Cannot perform operation on frozen unit ccs-run-x.scope.")
                    : new SystemdRunProbeResult(true);
            });

            var ex = Assert.Throws<IsolationUnavailableException>(
                () => StartPinned(options, Sh("echo first"), bus: true));
            ex.Reason.Should().Be(IsolationUnavailableException.SliceFrozen,
                "frozen-отказ пробы — отказ с названной причиной, а не fail-open без изоляции");

            using var process = StartPinned(options, Sh("echo second"), bus: true);
            calls.Should().Be(2,
                "frozen-результат не кэширован — вторая проба реальная; успешная — кэширована, третьего вызова нет");
        }
        finally
        {
            LocalProcessRunner.StopScope = prevStop;
            try { Directory.Delete(dir, recursive: true); } catch { /* best-effort */ }
        }
    }

    // Срез заморожен на диске (поддельный cgroupfs, раскладка прод-хоста как в
    // CgroupSlicesTests): отказ до process.Start(), фейковый systemd-run не вызван.
    // Локальная модель отказывается по своему slice, облачный запуск в том же окне
    // живёт (инцидент 21.11: морозить локальные — не значит морозить все).
    [Fact]
    public void ЗамороженныйSlice_ОтказДоProcessStart()
    {
        if (OperatingSystem.IsWindows()) return;

        var root = Path.Combine(Path.GetTempPath(), "lpr_frozen_" + Guid.NewGuid().ToString("N")[..8]);
        const string user = "user.slice/user-1000.slice/user@1000.service";
        Directory.CreateDirectory(Path.Combine(root, user, "app.slice", "ccs.service"));
        var cgroupFile = Path.Combine(root, "self.cgroup");
        File.WriteAllText(cgroupFile, $"0::/{user}/app.slice/ccs.service\n");
        var agents = Path.Combine(root, user, "ccs.slice", "ccs-agents.slice");
        var local = Path.Combine(agents, "ccs-agents-local.slice");
        Directory.CreateDirectory(local);
        File.WriteAllText(Path.Combine(agents, "cgroup.freeze"), "0\n");
        File.WriteAllText(Path.Combine(local, "cgroup.freeze"), "1\n");

        var (dir, fake) = FakeSystemdRun();
        var prevStop = LocalProcessRunner.StopScope;
        LocalProcessRunner.StopScope = (_, _) => { };
        try
        {
            // StartPinned, а не подмена на весь тест: чужой хост в параллельной коллекции
            // подменил бы Instance на Enabled=false, и отказ по замороженному slice просто
            // не случился бы (дефект 45966667, см. комментарий к StartВоВремяЗаморозки).
            var options = new IsolationOptions { Enabled = true, SystemdRunPath = fake };
            using var probe = ProbeSeam((_, _, _, _) => new SystemdRunProbeResult(true));
            using var frozen = SliceFrozenSeam(s => CgroupSlices.IsFrozen(s, cgroupFile, root));

            var ex = Assert.Throws<IsolationUnavailableException>(
                () => StartPinned(options, Sh("echo x") with { LocalModel = true }, bus: true));
            ex.Reason.Should().Be(IsolationUnavailableException.SliceFrozen);
            ex.Slice.Should().Be("ccs-agents-local.slice", "отказ по фактически выбранному slice");
            // Не «папка пуста», а «нет вызова с нашей командой»: чужой Start, попавший в
            // микроокно нашей публикации, оставил бы здесь свой файл со своим юнитом —
            // пустота папки снова зависела бы от удачи.
            Directory.GetFiles(dir, "args-*.txt")
                .SelectMany(File.ReadAllLines)
                .Should().NotContain(a => a.Contains("echo x"),
                    "отказ до process.Start(): фейковый systemd-run под наши аргументы не вызван ни разу");

            // Облачный запуск в том же окне не затронут: его slice не заморожен.
            using var cloud = StartPinned(options, Sh("echo cloud"), bus: true);

            // Нет cgroup-файла — IsFrozen отвечает false (прежнее fail-open поведение):
            // исключения нет, запуск идёт как раньше.
            LocalProcessRunner.SliceIsFrozen = s => CgroupSlices.IsFrozen(s, Path.Combine(root, "нет.cgroup"), root);
            using var plain = StartPinned(options, Sh("echo plain") with { LocalModel = true }, bus: true);
        }
        finally
        {
            LocalProcessRunner.StopScope = prevStop;
            try { Directory.Delete(root, recursive: true); } catch { /* best-effort */ }
            try { Directory.Delete(dir, recursive: true); } catch { /* best-effort */ }
        }
    }

    // --- Отложенные гашения (S3) ---
    // Сбой гашения (таймаут/исключение/ненулевой код кроме 0 и 5) не исчезает с warning'ом:
    // имя кладётся in-memory списком по имени unit и повторяется — после следующего успешного
    // запуска, общим таймером и ручным тиком; успех снимает запись. Состояние процесс-глобальное
    // (лок по имени, не по экземпляру): тест начинается и заканчивается ResetDeferredForTests,
    // как тесты пробы начинают и заканчиваются сбросом её кэша.

    // Отказ кладёт unit ровно один раз; следующий успешный запуск и ручной тик повторяют
    // гашение; успех удаляет запись — дальше stop не вызывается. Обёртка должна применяться
    // в оба запуска, поэтому проба и замороженность изолированы (ProbeSeam/SliceFrozenSeam):
    // чужие прогоны чистят общий кэш пробы, а боевой срез хоста бывает заморожен окном
    // бенча. Живые Start — через StartPinned: подмена опций и шины на весь тест давала тот
    // же флак, что у StartВоВремяЗаморозки (дефект 45966667): без обёртки гашения нет вовсе.
    // «Ровно один раз» проверяется счётчиком повтора на один запуск: две записи одного
    // имени дали бы два повтора.
    [Fact]
    public async Task НеудачноеГашение_ПовторяетсяПослеЗапускаИТаймера()
    {
        if (OperatingSystem.IsWindows()) return;

        var (dir, fake) = FakeSystemdRun();
        var prevStop = LocalProcessRunner.StopScope;
        string? ourUnit = null;
        var ours = 0;
        var firstFailed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var retried = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        LocalProcessRunner.StopScope = (_, unit) =>
        {
            // Чужой процесс в окне (параллельные тесты других коллекций): не ругаем его —
            // чужой отказ не должен заводить запись в общий список ради нашего теста.
            if (unit != ourUnit) return;
            if (Interlocked.Increment(ref ours) == 1)
            {
                firstFailed.TrySetResult();
                throw new LocalProcessRunner.ScopeStopFailedException("code-1", "шина отказала");
            }
            retried.TrySetResult();
        };
        try
        {
            LocalProcessRunner.ResetDeferredForTests();
            var options = new IsolationOptions { Enabled = true, SystemdRunPath = fake };
            using var probe = ProbeSeam((_, _, _, _) => new SystemdRunProbeResult(true));
            using var frozen = SliceFrozenSeam(_ => false);

            // Оболочка ждёт stdin: выход — только когда имя уже известно шву (как в тесте
            // про шов момента запуска), иначе первый отказ про нас мог бы уйти не в тот счёт.
            using var p1 = StartPinned(options, new ProcessSpec
            {
                FileName = "sh",
                Args = ["-c", "echo готово; read _"],
                Track = false,
            }, bus: true);
            (await p1.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)))
                .Should().Be("готово");
            ourUnit = UnitOf(dir, p1.Id);
            p1.StandardInput.Close();
            await p1.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));

            // Гашение по выходу приходит с задержкой (Exited + Task.Run — то, из-за чего
            // шов фиксируется на запуске): ждём первый отказ ЯВНО, иначе запись могла бы
            // не существовать к моменту следующего запуска и повтор не обязан случиться.
            // Ждём СОБЫТИЕ из шва; таймер — только предохранитель с щедрым потолком:
            // под нагрузкой хоста (load1 > 100) фоновый поток запаздывает на минуты,
            // и дефолтные 10 с давали флак (дефект 45367c26).
            (await Task.WhenAny(firstFailed.Task, Task.Delay(TimeSpan.FromSeconds(60))))
                .Should().Be(firstFailed.Task,
                    "гашение по выходу дошло до шва (предохранитель 60 с: под нагрузкой Exited+Task.Run запаздывает)");

            // Отложенная запись регистрируется ПОСЛЕ броска шва (RunDeferredStop → catch →
            // DeferStop), а firstFailed ставится ДО броска: одного ожидания события мало —
            // повтор следующего запуска (Task.Run(RetryDeferredStops)) успевал сделать снимок
            // ещё пустого списка, и запись ждала своего 5-минутного таймера (гонка находилась
            // при расследовании дефекта 627d7933: тест краснел 5 раз из 5 при наличии рядом
            // новых тест-кейсов, сдвигавших потоковое расписание). Ждём саму запись.
            var entryDeadline = DateTime.UtcNow.AddSeconds(10);
            while (!LocalProcessRunner.HasDeferredStopForTests(ourUnit) && DateTime.UtcNow < entryDeadline)
                await Task.Delay(10);
            LocalProcessRunner.HasDeferredStopForTests(ourUnit).Should().BeTrue(
                "отложенная запись зарегистрирована до следующего запуска — иначе повтор не обязателен");

            // Следующий успешный запуск — момент повтора (шина жива, обёртка работала).
            // Повтор идёт через Task.Run(RetryDeferredStops) в ранере (LocalProcessRunner.cs:76) —
            // фоновый поток, под нагрузкой его запуск запаздывает; ждём событие шва,
            // таймер лишь предохранитель.
            using var p2 = StartPinned(options, Sh("echo следующий"), bus: true);
            (await Task.WhenAny(retried.Task, Task.Delay(TimeSpan.FromSeconds(60))))
                .Should().Be(retried.Task,
                    "следующий успешный запуск повторяет отложенное гашение (предохранитель 60 с: Task.Run(RetryDeferredStops) под нагрузкой запаздывает)");
            Volatile.Read(ref ours).Should().Be(2,
                "отказ кладёт unit один раз: повтор ровно один на запуск");

            // Успех снял запись: ручной тик больше не зовёт stop. Свой же unit p2 — тоже
            // снят его штатным гашением по выходу.
            LocalProcessRunner.RunDeferredTickNow();
            await Task.Delay(300);
            Volatile.Read(ref ours).Should().Be(2, "успех удаляет запись: тик после него не гасит");
        }
        finally
        {
            LocalProcessRunner.StopScope = prevStop;
            LocalProcessRunner.ResetDeferredForTests();
            try { Directory.Delete(dir, recursive: true); } catch { /* best-effort */ }
        }
    }

    // Гонка двух повторов одного scope: активен один (лок по имени), а поздний отказ старой
    // попытки после успеха новой не возвращает запись — тик после гонки не гасит вовсе.
    // Синхронизация — по факту завершения второй попытки, а не по удаче (находка ревью R-S3):
    // пока первая держится в шву, вторая может завершиться, только если TryBeginRetry ей
    // отказал; поэтому главный поток снимает запись уже после того, как вторая попытка
    // взяла лок. Снятие guard'а «один активный повтор» в TryBeginRetry (проба 1) краснит
    // ожидание «вторая попытка пыталась взять повтор»: без guard'а она входит в шов и не
    // завершается, пока её не отпустит oldSide. (Проба 2 — снятие записи в EndRetry по
    // отказу — здесь no-op: запись уже снята CompleteDeferred; её проверяет соседний тест
    // «ОтказПовтора_ОставляетЗапись».)
    [Fact]
    public async Task ДваПовтораОдногоScope_УстаревшийОтказНеВозвращаетЗаписьПослеУспеха()
    {
        if (OperatingSystem.IsWindows()) return;

        var prevStop = LocalProcessRunner.StopScope;
        var unit = LocalProcessRunner.NewScopeUnitName();
        var oldSide = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        LocalProcessRunner.StopScope = (_, u) =>
        {
            if (u != unit) return;
            // Первая попытка — «старая»: держится до успеха новой, её отказ придёт ПОСЛЕ него.
            // Блокировка здесь — сам механизм гонки: она держится на рабочем потоке повтора.
            Interlocked.Increment(ref calls);
            entered.TrySetResult();
            oldSide.Task.Wait(TimeSpan.FromSeconds(10)).Should().BeTrue();
            throw new LocalProcessRunner.ScopeStopFailedException("code-1", "старая попытка отказала");
        };
        try
        {
            LocalProcessRunner.ResetDeferredForTests();
            // Запись — как после отказа реального гашения: тот же путь, что у Exited-обработчика
            LocalProcessRunner.RunDeferredStop(
                (_, u) => { if (u == unit) throw new LocalProcessRunner.ScopeStopFailedException("code-1", "отказ"); },
                "systemctl", unit);

            var a = Task.Run(LocalProcessRunner.RetryDeferredStops); // старая попытка
            (await Task.WhenAny(entered.Task, Task.Delay(5000)))
                .Should().Be(entered.Task, "первый повтор вошёл в шов");
            var b = Task.Run(LocalProcessRunner.RetryDeferredStops); // вторая — не должна войти, пока a активен

            // Пока первая держится в шву, вторая может завершиться, только если TryBeginRetry
            // ей отказал (путь «false → конец» — единственный незаблокированный). Значит,
            // снимая запись после этого ожидания, мы снимаем её уже после того, как вторая
            // попытка взяла лок: её исход определяет guard, а не то, кто раньше успел.
            // Без guard'а вторая входит в шов и не завершается до отпуска oldSide → краснеет здесь.
            (await Task.WhenAny(b, Task.Delay(3000)))
                .Should().Be(b, "вторая попытка пыталась взять повтор при живой записи");
            // Успех новой попытки — чужим путём (тот же учёт, что у гашения по выходу):
            // снимает запись, пока старая попытка всё ещё держится в своём вызове
            LocalProcessRunner.CompleteDeferred(unit);
            oldSide.TrySetResult();

            await Task.WhenAny(Task.WhenAll(a, b), Task.Delay(10000));
            a.IsCompleted.Should().BeTrue();
            b.IsCompleted.Should().BeTrue();

            Volatile.Read(ref calls).Should().Be(1,
                "одновременные тики одного unit: активен один, второй не вошёл в шов");
            Thread.Sleep(300); // фону (отказу старой попытки) дан шанс ошибиться
            LocalProcessRunner.RunDeferredTickNow();
            Thread.Sleep(300);
            Volatile.Read(ref calls).Should().Be(1,
                "записи нет: поздний отказ старой попытки не вернул её, тик после гонки не гасит");
        }
        finally
        {
            LocalProcessRunner.StopScope = prevStop;
            LocalProcessRunner.ResetDeferredForTests();
        }
    }

    // Отказ повтора оставляет запись в очереди (находка ревью R-S3, Major 2): первая попытка
    // падает — юнит остаётся в списке, и следующий ручной тик зовёт stop снова. Снятие записи
    // в EndRetry при ok:false (проба 2: else → _deferredStops.Remove(unit)) поэтому краснит
    // ожидание второго входа: после отказа записи нет, и второй тик в шов не входит.
    // Второй тик идёт после полного завершения первой попытки (await a): запись больше не
    // занята активным повтором, и второй вход блокируется только отсутствием записи.
    [Fact]
    public async Task ОтказПовтора_ОставляетЗапись_СледующийТикЗовётСтопСнова()
    {
        if (OperatingSystem.IsWindows()) return;

        var prevStop = LocalProcessRunner.StopScope;
        var unit = LocalProcessRunner.NewScopeUnitName();
        var calls = 0;
        var entered2 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        LocalProcessRunner.StopScope = (_, u) =>
        {
            if (u != unit) return;
            // Первая попытка падает (обычный путь EndRetry(ok:false)), вторая входит и
            // возвращает успех: сам вход второго тика — доказательство, что запись осталась.
            if (Interlocked.Increment(ref calls) == 1)
                throw new LocalProcessRunner.ScopeStopFailedException("code-1", "первая попытка отказала");
            entered2.TrySetResult();
        };
        try
        {
            LocalProcessRunner.ResetDeferredForTests();
            LocalProcessRunner.RunDeferredStop(
                (_, u) => { if (u == unit) throw new LocalProcessRunner.ScopeStopFailedException("code-1", "отказ"); },
                "systemctl", unit);

            var a = Task.Run(LocalProcessRunner.RetryDeferredStops); // первый тик: попытка падает
            (await Task.WhenAny(a, Task.Delay(5000)))
                .Should().Be(a, "первый тик зовёт stop по отложенной записи");
            Volatile.Read(ref calls).Should().Be(1, "первый тик зовёт stop ровно один раз");

            LocalProcessRunner.RunDeferredTickNow(); // второй тик: обязан позвать stop снова
            (await Task.WhenAny(entered2.Task, Task.Delay(5000)))
                .Should().Be(entered2.Task, "отказ повтора оставляет запись: следующий тик зовёт stop снова");
            Volatile.Read(ref calls).Should().Be(2, "два тика — ровно два вызова: отказ не дублирует запись");
        }
        finally
        {
            LocalProcessRunner.StopScope = prevStop;
            LocalProcessRunner.ResetDeferredForTests();
        }
    }
}
