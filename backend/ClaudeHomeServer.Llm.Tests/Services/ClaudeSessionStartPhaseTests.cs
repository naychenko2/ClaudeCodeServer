using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Фазы старта хода (TurnStartPhaseMessage): «done» шлётся один раз, по первому событию самого
// хода, и только после показанной фазы; ход в очереди не теряет «queued» от событий идущего.
// Плюс секундомеры фаз (GetStartTimings), повторный «queued» за идущим ходом (хвосты bc852f0e,
// 137df65c) и D1 смоука TS-10: replay-эхо user-строки — вход в CLI, а не событие ответа модели,
// «done» по нему не срабатывает. Приватные CliRun/ProcessLineAsync/EmitStartPhaseAsync/Note* —
// через reflection (приём соседних тестов); GetStartTimings — internal, через InternalsVisibleTo.
public class ClaudeSessionStartPhaseTests : IDisposable
{
    private static readonly Type CliRunType =
        typeof(ClaudeSession).GetNestedType("CliRun", BindingFlags.NonPublic)!;
    private static readonly MethodInfo ProcessLine =
        typeof(ClaudeSession).GetMethod("ProcessLineAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly MethodInfo EmitPhase =
        typeof(ClaudeSession).GetMethod("EmitStartPhaseAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly MethodInfo BeginTimings =
        typeof(ClaudeSession).GetMethod("BeginStartTimings", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly MethodInfo NoteSpawnM =
        typeof(ClaudeSession).GetMethod("NoteSpawn", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly MethodInfo NoteInitM =
        typeof(ClaudeSession).GetMethod("NoteInit", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly MethodInfo NoteFirstEventM =
        typeof(ClaudeSession).GetMethod("NoteFirstEvent", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly MethodInfo NoteFirstContentM =
        typeof(ClaudeSession).GetMethod("NoteFirstContent", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly MethodInfo NoteFirstByteM =
        typeof(ClaudeSession).GetMethod("NoteFirstByte", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly FieldInfo McpServerCountField =
        typeof(ClaudeSession).GetField("_turnMcpServerCount", BindingFlags.NonPublic | BindingFlags.Instance)!;
    private static readonly FieldInfo QueuedTurnsField =
        typeof(ClaudeSession).GetField("_queuedTurns", BindingFlags.NonPublic | BindingFlags.Instance)!;

    private static readonly MethodInfo StopIncompatibleM =
        typeof(ClaudeSession).GetMethod("StopIncompatibleRunAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;

    private static readonly FieldInfo TurnLockField =
        typeof(ClaudeSession).GetField("_turnLock", BindingFlags.NonPublic | BindingFlags.Instance)!;

    // Лаунчер-заглушка: Kill ничего не убивает (процесс в тесте — пустой), остальное тесту не нужно.
    private sealed class StubLauncher : ClaudeHomeServer.Services.Execution.IProcessLauncher
    {
        public bool IsSandboxed => false;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public ClaudeHomeServer.Services.Execution.IPathMapper Paths => ClaudeHomeServer.Services.Execution.IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "fake-claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;
        public Process Start(ClaudeHomeServer.Services.Execution.ProcessSpec spec) => throw new NotSupportedException();
        public void Kill(Process process, string? turnId = null) { }
        public int EstimateCommandLineLength(ClaudeHomeServer.Services.Execution.ProcessSpec spec) => 0;
    }

    private readonly List<Process> _fake = [];
    public void Dispose() { foreach (var p in _fake) ProcessTestCleanup.SafeDispose(p); }

    private const string Event =
        """{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}}""";

    private object NewRun()
    {
        var run = Activator.CreateInstance(CliRunType, nonPublic: true)!;
        var process = new Process();
        _fake.Add(process);
        CliRunType.GetProperty("Process")!.SetValue(run, process);
        CliRunType.GetProperty("Signature")!.SetValue(run, "test");
        return run;
    }

    private static (ClaudeSession Session, List<string> Phases) NewSession()
    {
        var phases = new List<string>();
        var context = new LlmSessionContext(
            RootPath: Path.GetTempPath(),
            OnMessage: msg =>
            {
                if (msg is TurnStartPhaseMessage p) lock (phases) phases.Add(p.Phase);
                return Task.CompletedTask;
            },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null, TasksMcp: null);
        return (new ClaudeSession(new Session(), context), phases);
    }

    private static Task Emit(ClaudeSession s, string phase) => (Task)EmitPhase.Invoke(s, [phase])!;
    private static Task Line(ClaudeSession s, object run) => (Task)ProcessLine.Invoke(s, [run, Event])!;
    private static void Begin(ClaudeSession s) => _ = BeginTimings.Invoke(s, [Stopwatch.GetTimestamp()]);
    private static void Spawn(ClaudeSession s, long ts) => _ = NoteSpawnM.Invoke(s, [ts]);
    private static void Init(ClaudeSession s) => _ = NoteInitM.Invoke(s, []);
    private static void FirstEvent(ClaudeSession s) => _ = NoteFirstEventM.Invoke(s, [JsonDocument.Parse(Event).RootElement]);
    private static void FirstContent(ClaudeSession s, string line) => _ = NoteFirstContentM.Invoke(s, [JsonDocument.Parse(line).RootElement]);
    private static void FirstByte(ClaudeSession s) => _ = NoteFirstByteM.Invoke(s, []);
    private static void SetQueued(ClaudeSession s, int n) => QueuedTurnsField.SetValue(s, n);

    [Fact]
    public async Task Порядок_queued_context_launching_waiting_done_ОдинDone()
    {
        var (s, phases) = NewSession();
        var run = NewRun();
        foreach (var ph in new[] { "queued", "context", "launching", "waiting" }) await Emit(s, ph);
        await Line(s, run);
        await Line(s, run);
        phases.Should().Equal("queued", "context", "launching", "waiting", "done");
    }

    [Fact]
    public async Task Done_БезПоказаннойФазы_НеШлётся()
    {
        var (s, phases) = NewSession();
        await Line(s, NewRun());
        phases.Should().BeEmpty();
    }

    [Fact]
    public async Task ОчередьAB_СобытияХодаA_НеСнимаютQueued_DoneОдинРазПослеПервогоСобытияB()
    {
        var (s, phases) = NewSession();
        var run = NewRun();
        // ход A стартовал и уже получил первое событие
        await Emit(s, "context");
        await Line(s, run);
        // ход B встал в очередь, A продолжает стримить
        await Emit(s, "queued");
        await Line(s, run);
        await Line(s, run);
        phases.Should().Equal("context", "done", "queued");
        // B взял замок и получил первое событие
        await Emit(s, "context");
        await Line(s, run);
        await Line(s, run);
        phases.Should().Equal("context", "done", "queued", "context", "done");
    }

    [Fact]
    public async Task ХвостПродолжения_SkipResults_НеШлётDone()
    {
        var (s, phases) = NewSession();
        var run = NewRun();
        await Emit(s, "context");
        CliRunType.GetField("SkipResults")!.SetValue(run, 1);
        await Line(s, run);
        phases.Should().Equal("context");
        CliRunType.GetField("SkipResults")!.SetValue(run, 0);
        await Line(s, run);
        phases.Should().Equal("context", "done");
    }

    // ——— Секундомеры фаз старта (GetStartTimings) ———

    [Fact]
    public void Секундомеры_БезСпавна_Null_ПолныйПоток_Неотрицательные()
    {
        var (s, _) = NewSession();
        Begin(s);
        var t = s.GetStartTimings();
        // Процесс не спавнился, init не дошёл, промпт не опубликован: фазы — null, а не 0
        // (0 — настоящее значение, -1 — «не наблюдалось», см. поле _turnSpawnToInitMs).
        t.QueueWaitMs.Should().BeGreaterThanOrEqualTo(0);
        t.PromptAssemblyMs.Should().BeNull();
        t.SpawnToInitMs.Should().BeNull();
        t.InitToFirstEventMs.Should().BeNull();

        // Полный поток: спавн → init → первое событие — значения реальные, неотрицательные.
        Spawn(s, Stopwatch.GetTimestamp());
        Init(s);
        FirstEvent(s);
        var full = s.GetStartTimings();
        full.SpawnToInitMs.Should().BeGreaterThanOrEqualTo(0);
        full.InitToFirstEventMs.Should().BeGreaterThanOrEqualTo(0);
    }

    [Fact]
    public async Task ПовторныйСпавнВРетрае_ФазыОтражаютПоследнююПопытку()
    {
        var (s, _) = NewSession();
        Begin(s);
        // Первая попытка: процесс спавнен, init дошёл через 120+ мс, затем умер, не отдав
        // ни одного события своего хода (путь DiedEmpty-ретрая).
        Spawn(s, Stopwatch.GetTimestamp());
        await Task.Delay(120);
        Init(s);
        // Ретрай стартует новый процесс: свой спавн, свой init, своё первое событие.
        Spawn(s, Stopwatch.GetTimestamp());
        Init(s);
        FirstEvent(s);
        var t = s.GetStartTimings();
        // Фазы относятся к последней попытке: первая (её init старше на 120+ мс) осталась бы
        // без сброса защёлок в NoteSpawn — мутация «убрать сброс» краснит обе строки.
        t.SpawnToInitMs.Should().BeLessThan(60);
        t.InitToFirstEventMs.Should().BeLessThan(60);
    }

    // Порядок записей внутри NoteSpawn (сброс раньше _turnSpawnTs, хвост e33b6bd2) тестом не
    // ловится: финальные состояния «сброс→запись» и «запись→сброс» идентичны, а единственный
    // различимый сценарий — опоздавший NoteInit читателя строго внутри NoteSpawn — это окно в
    // две Volatile-записи (~нс): его попадание неустойчиво в обе стороны (в предсостоянии без
    // init старого новый порядок сам оставляет окно «сброс уже, спавн ещё старый»). Детерминирован
    // только сам факт сброса к моменту нового спавна — его держит тест выше.

    [Fact]
    public async Task ПослеНовогоСпавна_InitМеряетсяОтНового()
    {
        // Соседний с хвостом e33b6bd2 случай: строка init доходит уже после NoteSpawn нового
        // спавна. Одиночный поток не отличает опоздавший init старого процесса от первого init
        // нового — проверяется сброс защёлок: после нового спавна первый NoteInit (им и будет
        // эта строка) меряет SpawnToInit от нового спавна и закрывает защёлку, второй Init —
        // no-op. Сброс в NoteSpawn открыл защёлки ДО записи _turnSpawnTs — к моменту нового
        // спавна старый init не защёлкнут и фазу от себя не даёт.
        // Мутация «убрать сброс в NoteSpawn»: первый после спавна NoteInit — no-op (защёлкнут
        // старым init), второй — тоже no-op — SpawnToInit остаётся значением старой попытки.
        var (s, _) = NewSession();
        Begin(s);
        // Старая попытка полностью измерена: её init давно дошёл (фаза старой — сотни мс).
        Spawn(s, Stopwatch.GetTimestamp());
        await Task.Delay(200);
        Init(s);
        FirstEvent(s);
        s.GetStartTimings().SpawnToInitMs.Should().BeGreaterThanOrEqualTo(150, "фаза старой попытки — старая");

        // Новый спавн, затем — строка init, дошедшая после него (опоздавшая или нового
        // процесса — одиночный поток их не различает): первая закрывает защёлку и меряет
        // SpawnToInit от нового спавна, а не от старого инициатора.
        Spawn(s, Stopwatch.GetTimestamp());
        Init(s);
        // Второй Init — no-op: защёлка уже закрыта предыдущим.
        Init(s);
        FirstEvent(s);
        var t = s.GetStartTimings();
        t.SpawnToInitMs.Should().NotBeNull();
        t.SpawnToInitMs.Should().BeLessThan(60,
            "после нового спавна фаза меряется от нового спавна, а не от старого инициатора");
        t.InitToFirstEventMs.Should().BeGreaterThanOrEqualTo(0);
    }

    // ——— TS-19: первое содержимое (FirstContentMs) и явный факт спавна (Spawned) ———

    [Fact]
    public void FirstContent_НаMessageStartНеСрабатывает_СтавитсяОдинРазНаПервомСодержимом()
    {
        var (s, _) = NewSession();
        Begin(s);
        Spawn(s, Stopwatch.GetTimestamp());
        Init(s);
        // Локальный прокси отдаёт message_start до префилла: защёлка на нём закрываться не
        // должна — на нём и построен новый замер (дефект существующего InitToFirstEventMs).
        FirstContent(s, MsgStart);
        s.GetStartTimings().FirstContentMs.Should().BeNull("message_start — не содержимое");
        FirstContent(s, SubagentBlockStart);
        s.GetStartTimings().FirstContentMs.Should().BeNull("контент сабагента — не контент основного агента");
        // Размышление — тоже содержимое (у Claude оно раньше в паспорт не попадало вовсе).
        FirstContent(s, ThinkingDelta);
        var v = s.GetStartTimings().FirstContentMs;
        v.Should().NotBeNull();
        v.Should().BeGreaterThanOrEqualTo(0);
        // Срабатывает один раз: последующие содержимые защёлку не двигают.
        FirstContent(s, BlockStart);
        FirstContent(s, TextDelta);
        s.GetStartTimings().FirstContentMs.Should().Be(v, "защёлка срабатывает один раз за попытку");
    }

    [Fact]
    public async Task FirstContent_ПослеНовогоСпавнаСбрасываетсяИМеряетсяОтНовогоInit()
    {
        // Названный тест мутации «убрать сброс защёлки в NoteSpawn»: без сброса в защёлке
        // остаётся значение первой попытки — краснеют обе проверки после второго спавна.
        var (s, _) = NewSession();
        Begin(s);
        Spawn(s, Stopwatch.GetTimestamp());
        Init(s);
        await Task.Delay(120);
        FirstContent(s, TextDelta);
        s.GetStartTimings().FirstContentMs.Should().BeGreaterThanOrEqualTo(100, "фаза первой попытки — первая");

        // Ретрай: новый процесс. Сброс открыл защёлки до записи _turnSpawnTs (хвост e33b6bd2).
        Spawn(s, Stopwatch.GetTimestamp());
        s.GetStartTimings().FirstContentMs.Should().BeNull("новый спавн открывает защёлку первого содержимого");
        Init(s);
        FirstContent(s, TextDelta);
        s.GetStartTimings().FirstContentMs.Should().NotBeNull().And.BeLessThan(60,
            "после нового спавна фаза меряется от нового init, а не от старого");
    }

    [Fact]
    public void Spawned_БезСпавнаЛожь_ПослеСпавнаИстина_НовыйХодСноваЛожь()
    {
        var (s, _) = NewSession();
        Begin(s);
        s.GetStartTimings().Spawned.Should().BeFalse("процесс на этом ходу не спавнился — false, а не null");
        Spawn(s, Stopwatch.GetTimestamp());
        // Факт спавна, а не факт init: init не дошёл, SpawnToInitMs — null, но процесс
        // спавнен — и именно ради этого различия поле явное.
        s.GetStartTimings().Spawned.Should().BeTrue();
        s.GetStartTimings().SpawnToInitMs.Should().BeNull();
        // Следующий ход (same-process) сбрасывает: замер принадлежит ходу, а не сессии.
        Begin(s);
        s.GetStartTimings().Spawned.Should().BeFalse();
        s.GetStartTimings().FirstContentMs.Should().BeNull("BeginStartTimings сбрасывает и защёлку первого содержимого");
    }

    // ——— TS-20: от спавна до первого байта stdout (SpawnToFirstByteMs), число MCP-серверов конфига ———

    [Fact]
    public void ПервыйБайт_БезСпавнаNull_СтавитсяОдинРазНаНесколькихЧанках()
    {
        var (s, _) = NewSession();
        Begin(s);
        // same-process ход: спавна нет — замера нет (null, а не 0), тот же смысл, что у NoteInit.
        FirstByte(s);
        s.GetStartTimings().SpawnToFirstByteMs.Should().BeNull("без спавна фаза не измеряется");
        Spawn(s, Stopwatch.GetTimestamp());
        FirstByte(s);
        var v = s.GetStartTimings().SpawnToFirstByteMs;
        v.Should().NotBeNull();
        v.Should().BeGreaterThanOrEqualTo(0);
        // Несколько чанков подряд защёлку не двигают: мерится первый байт, а не каждый следующий.
        FirstByte(s);
        FirstByte(s);
        s.GetStartTimings().SpawnToFirstByteMs.Should().Be(v, "защёлка срабатывает один раз за попытку");
    }

    [Fact]
    public void ПервыйБайт_ПослеНовогоСпавнаСбрасываетсяИМеряетсяОтНового()
    {
        // Названный тест мутации «убрать сброс защёлки первого байта в NoteSpawn»: без сброса
        // в защёлке остаётся значение первой попытки — краснеют обе проверки после второго спавна.
        // Время не ждём: первый спавн «сдвинут в прошлое» на секунду через подставной timestamp,
        // поэтому фаза первой попытки заведомо не меньше 1000 мс, а вторая — от «сейчас».
        var (s, _) = NewSession();
        Begin(s);
        Spawn(s, Stopwatch.GetTimestamp() - Stopwatch.Frequency);
        FirstByte(s);
        var first = s.GetStartTimings().SpawnToFirstByteMs;
        first.Should().BeGreaterThanOrEqualTo(1000, "фаза первой попытки — от подставного спавна секундой раньше");

        // Ретрай: новый процесс. Сброс открыл защёлку до записи _turnSpawnTs (хвост e33b6bd2).
        Spawn(s, Stopwatch.GetTimestamp());
        s.GetStartTimings().SpawnToFirstByteMs.Should().BeNull("новый спавн открывает защёлку первого байта");
        FirstByte(s);
        s.GetStartTimings().SpawnToFirstByteMs.Should().NotBeNull().And.BeLessThan(first!.Value,
            "после нового спавна фаза меряется от нового спавна, а не от старого");
    }

    [Fact]
    public void ПервыйБайтИЧислоMcpСерверов_НовыйХодСбрасывает()
    {
        var (s, _) = NewSession();
        Begin(s);
        Spawn(s, Stopwatch.GetTimestamp());
        FirstByte(s);
        s.GetStartTimings().SpawnToFirstByteMs.Should().NotBeNull();
        // Счётчик пишет место сборки конфига (Volatile-поле, см. вызов BuildTurnMcpConfig); здесь
        // задан напрямую: проверяется сброс и null-семантика, а не подсчёт (он = mcpServerNames.Count).
        McpServerCountField.SetValue(s, 36);
        s.GetStartTimings().McpServerCount.Should().Be(36);
        // Следующий ход (same-process) сбрасывает оба: замер принадлежит ходу, а не сессии.
        Begin(s);
        s.GetStartTimings().SpawnToFirstByteMs.Should().BeNull("BeginStartTimings сбрасывает защёлку первого байта");
        s.GetStartTimings().McpServerCount.Should().BeNull("BeginStartTimings сбрасывает счётчик MCP-серверов");
    }

    // Лаунчер-«CLI»: молчаливый сон; в момент Start читает temp-конфиг, на который указывает
    // --mcp-config, и запоминает число его серверов — то, что реально поехало в запуск хода.
    private sealed class McpConfigCapturingLauncher(TaskCompletionSource started)
        : ClaudeHomeServer.Services.Execution.IProcessLauncher
    {
        public int? ConfigServerCount { get; private set; }
        public bool IsSandboxed => false;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public ClaudeHomeServer.Services.Execution.IPathMapper Paths => ClaudeHomeServer.Services.Execution.IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "fake-claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;
        public Process? Started { get; private set; }

        public Process Start(ClaudeHomeServer.Services.Execution.ProcessSpec spec)
        {
            var i = spec.Args.ToList().IndexOf("--mcp-config");
            if (i >= 0)
                ConfigServerCount = JsonNode.Parse(File.ReadAllText(spec.Args[i + 1]))!["mcpServers"]!.AsObject().Count;

            var fake = new ClaudeHomeServer.Services.Execution.ProcessSpec
            {
                FileName = OperatingSystem.IsWindows() ? "cmd.exe" : "/bin/sh",
                Args = OperatingSystem.IsWindows()
                    ? ["/c", "ping -n 120 127.0.0.1 >nul"]
                    : ["-c", "exec sleep 120"],
                WorkingDirectory = spec.WorkingDirectory,
                StdioEncoding = spec.StdioEncoding,
                EnableRaisingEvents = spec.EnableRaisingEvents,
                RedirectStdin = spec.RedirectStdin,
                Track = false,
            };
            Started = ClaudeHomeServer.Services.Execution.LocalProcessRunner.Instance.Start(fake);
            started.TrySetResult();
            return Started;
        }

        public int EstimateCommandLineLength(ClaudeHomeServer.Services.Execution.ProcessSpec spec) => 0;

        public void Kill(Process process, string? turnId = null)
        {
            try { process.Kill(entireProcessTree: true); }
            catch { /* уже мёртв */ }
        }
    }

    // TS-20: mcpServerCount паспорта берётся из РЕАЛЬНОГО BuildTurnMcpConfig хода, а не задан
    // тестом напрямую. Названный тест мутации «подменить mcpServerNames.Count в записи счётчика»:
    // число в паспорте перестаёт совпадать с числом серверов, которое лаунчер прочитал из --mcp-config.
    [Fact]
    public async Task ЧислоMcpСерверов_БерётсяИзРеальногоКонфигаХода()
    {
        var root = Path.Combine(Path.GetTempPath(), "ccs-mcpcount-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var exited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var launcher = new McpConfigCapturingLauncher(started);
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: m =>
            {
                if (m is ExitedMessage) exited.TrySetResult();
                return Task.CompletedTask;
            },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: new TasksMcpContext("http://localhost:5000", () => "tok", null, UseHttp: true),
            Launcher: launcher);
        var session = new ClaudeSession(new Session(), context);
        try
        {
            await session.SendMessageAsync("тестовый ход");
            var done = await Task.WhenAny(started.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().Be(started.Task, "процесс хода обязан стартовать");

            launcher.ConfigServerCount.Should().BeGreaterThan(0, "в конфиге хода есть хотя бы tasks");
            session.GetStartTimings().McpServerCount.Should().Be(launcher.ConfigServerCount,
                "число серверов паспорта = число серверов собранного --mcp-config этого хода");
        }
        finally
        {
            if (launcher.Started is { } cli) { try { cli.Kill(entireProcessTree: true); } catch { } }
            await Task.WhenAny(exited.Task, Task.Delay(TimeSpan.FromSeconds(30)));
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // ——— CP-M1: замер подбора личной памяти (recall-memory) из снимка контрибьюторов ———

    [Fact]
    public async Task RecallMemory_БерётсяИзСнимкаКонтрибьюторов_НовыйХодСбрасывает()
    {
        var root = Path.Combine(Path.GetTempPath(), "ccs-recallms-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var exited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var launcher = new McpConfigCapturingLauncher(started);
        // Контрибьютор, пишущий замер recall-memory в снимок таймингов — тот же словарь и та же
        // форма, что отдаёт обёртка реестра (PromptSectionContributorsRegistration) после BuildAsync.
        var bus = new ClaudeHomeServer.Services.Turn.TurnEventBus();
        bus.OnFilter<ClaudeHomeServer.Services.Turn.PromptAssembling>(100, (e, next) =>
        {
            e.ContributorTimingsMs["recall-memory"] = 320;
            return next();
        }, "Test.RecallMemory");
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: m =>
            {
                if (m is ExitedMessage) exited.TrySetResult();
                return Task.CompletedTask;
            },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: new TasksMcpContext("http://localhost:5000", () => "tok", null, UseHttp: true),
            Launcher: launcher,
            Events: bus);
        var session = new ClaudeSession(new Session(), context);
        try
        {
            await session.SendMessageAsync("тестовый ход");
            var done = await Task.WhenAny(started.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().Be(started.Task, "процесс хода обязан стартовать (сборка промпта предшествует спавну)");

            // Мутация «не переносить ContributorTimingsMs["recall-memory"] в снимок фаз» краснит
            // эту строку: поле остаётся -1 → null. Значение выбрано ниже порога SlowSections —
            // именно такие значения туда не попадают вовсе, а в паспорт обязаны доезжать все.
            session.GetStartTimings().RecallMemoryMs.Should().Be(320,
                "замер берётся из снимка контрибьюторов при любом значении, мимо порога медленных секций");

            // Следующий ход без контрибьюторов: замер принадлежит ходу, а не сессии.
            Begin(session);
            session.GetStartTimings().RecallMemoryMs.Should().BeNull("BeginStartTimings сбрасывает замер recall");
        }
        finally
        {
            if (launcher.Started is { } cli) { try { cli.Kill(entireProcessTree: true); } catch { } }
            await Task.WhenAny(exited.Task, Task.Delay(TimeSpan.FromSeconds(30)));
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // ——— Остановка несовместимого прогона (PrevRunStopWaitMs) ———

    private static ClaudeSession NewSessionWithStubLauncher()
    {
        var context = new LlmSessionContext(
            RootPath: Path.GetTempPath(), OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null, TasksMcp: null, Launcher: new StubLauncher());
        return new ClaudeSession(new Session(), context);
    }

    [Fact]
    public async Task ОстановкаПрошлогоПрогона_ЖдётЧитателя_ЗамерВПаспорте()
    {
        var s = NewSessionWithStubLauncher();
        Begin(s);
        s.GetStartTimings().PrevRunStopWaitMs.Should().BeNull("останавливать было нечего — null, а не 0");

        var run = NewRun();
        CliRunType.GetProperty("ReaderTask")!.SetValue(run, Task.Delay(300));
        await (Task)StopIncompatibleM.Invoke(s, [run, TimeSpan.FromSeconds(5)])!;

        s.GetStartTimings().PrevRunStopWaitMs.Should().BeGreaterThanOrEqualTo(250,
            "ожидание финализации читателя прошлого прогона входит в замер");
        CliRunType.GetField("SuppressExited")!.GetValue(run).Should().Be(true);

        // Новый ход сбрасывает замер: он принадлежит ходу, а не сессии
        Begin(s);
        s.GetStartTimings().PrevRunStopWaitMs.Should().BeNull();
    }

    [Fact]
    public async Task ОстановкаПрошлогоПрогона_ЗависшийЧитатель_НеБлокируетСверхПотолка()
    {
        var s = NewSessionWithStubLauncher();
        Begin(s);
        var run = NewRun();
        CliRunType.GetProperty("ReaderTask")!.SetValue(run, new TaskCompletionSource().Task);
        await (Task)StopIncompatibleM.Invoke(s, [run, TimeSpan.FromMilliseconds(200)])!;

        s.GetStartTimings().PrevRunStopWaitMs.Should().BeInRange(150, 3000);
    }

    // ——— Повторный «queued» за идущим ходом (первое событие, хвост 137df65c) ———

    [Fact]
    public async Task ОчередьЗаИдущимХодом_QueuedОтправленСноваПослеПервогоСобытия()
    {
        var (s, phases) = NewSession();
        var run = NewRun();
        // Ход A идёт, за ним запаркованы B и C: _queuedTurns считает и сам A — 3.
        await Emit(s, "context");
        SetQueued(s, 3);
        await Emit(s, "queued"); // B/C стоят — строка «В очереди» показана
        await Line(s, run); // первое событие A: «done» снял бы её, вернём для очереди
        phases.Should().Equal("context", "queued", "done", "queued");
    }

    [Fact]
    public async Task БезОчереди_ПовторногоQueuedНет()
    {
        var (s, phases) = NewSession();
        var run = NewRun();
        // За идущим ходом никого нет (_queuedTurns == 1 — только сам A): вернуть строку некому.
        await Emit(s, "context");
        SetQueued(s, 1);
        await Line(s, run);
        phases.Should().Equal("context", "done");
    }

    // ——— D1 смоука TS-10: replay-эхо не гасит строку статуса ———
    // Гейт «done» (ProcessLineAsync) — только по первому событию ответа модели нашего хода.
    // --replay-user-messages возвращает вход CLI (isReplay): эхо нашего сообщения и эхо
    // подсаженного task-notification — не событие ответа, «Запускаю…/Жду…» они не гасят.
    // Ветка case "user" (снятие PendingEchoUuid/SkipResults/ContinuationActive) не затронута.

    private const string Uuid = "11111111-2222-4333-8444-555555555555";
    // Содержимые строки (NoteFirstContent): message_start — НЕ содержимое (локальный прокси
    // отдаёт его до префилла — сам дефект замера InitToFirstEventMs, карточка b8f329c6);
    // начало контент-блока и дельты текста/размышления/инструмента — содержимое.
    private const string MsgStart =
        """{"type":"stream_event","event":{"type":"message_start","message":{"role":"assistant","content":[]}}}""";
    private const string BlockStart =
        """{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text"}}}""";
    private const string TextDelta =
        """{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}}""";
    private const string ThinkingDelta =
        """{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"h"}}}""";
    private const string SubagentBlockStart =
        """{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text"}},"parent_tool_use_id":"t1"}""";

    private static readonly string Echo =
        $$"""{"type":"user","message":{"role":"user","content":"ну как?"},"uuid":"{{Uuid}}","isReplay":true}""";
    private const string EchoForeign =
        """{"type":"user","message":{"role":"user","content":"<task-notification>done</task-notification>"},"uuid":"99999999-0000-4000-8000-000000000000","isReplay":true}""";
    private const string ToolResultLine =
        """{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}""";

    private static Task LineRaw(ClaudeSession s, object run, string line) => (Task)ProcessLine.Invoke(s, [run, line])!;
    private static void SetRun(object run, string field, object? v) => CliRunType.GetField(field)!.SetValue(run, v);
    private static string? GetRunStr(object run, string field) => (string?)CliRunType.GetField(field)!.GetValue(run);

    [Fact]
    public async Task ЭхоДоInit_НеГаситЗапускаю_DoneРовноОдинРазНаПервомStreamEvent()
    {
        var (s, phases) = NewSession();
        var run = NewRun();
        SetRun(run, "PendingEchoUuid", Uuid); // сообщение отправлено, эхо ожидается (ArmEchoWait)
        await Emit(s, "context");
        await Emit(s, "launching");
        await LineRaw(s, run, Echo); // CLI взял наше сообщение — эхо это вход CLI, не ответ модели
        phases.Should().Equal(new[] { "context", "launching" }, "эхо не гасит «Запускаю…»");
        await LineRaw(s, run, Event); // первое событие ответа модели — вот теперь «done»
        phases.Should().Equal(new[] { "context", "launching", "done" });
        await LineRaw(s, run, Event);
        phases.Should().Equal(new[] { "context", "launching", "done" }, "«done» ровно один раз");
    }

    [Fact]
    public async Task ЭхоПослеInit_ЖдуДержитсяДоПервогоStreamEvent()
    {
        var (s, phases) = NewSession();
        var run = NewRun();
        SetRun(run, "PendingEchoUuid", Uuid);
        await Emit(s, "context");
        await Emit(s, "launching");
        await Emit(s, "waiting"); // то же состояние, что даёт ветка init (EmitStartPhaseAsync("waiting") после init)
        await LineRaw(s, run, Echo);
        phases.Should().Equal(new[] { "context", "launching", "waiting" }, "эхо не гасит «Жду ответ модели…»");
        await LineRaw(s, run, Event);
        phases.Should().Equal(new[] { "context", "launching", "waiting", "done" });
    }

    [Fact]
    public async Task ЖивойПроцесс_ЭхоНеГаситЖду_СнимаетОжиданиеЭха_DoneНаПервомStreamEvent()
    {
        // Состояние после TrySubmitTurn + EmitStartPhaseAsync("waiting"): сообщение отдано
        // живому процессу прогона (same-process ход).
        var (s, phases) = NewSession();
        var run = NewRun();
        SetRun(run, "PendingEchoUuid", Uuid);
        await Emit(s, "context");
        await Emit(s, "waiting");
        await LineRaw(s, run, Echo);
        phases.Should().Equal(new[] { "context", "waiting" }, "эхо не гасит «Жду…» живого процесса");
        GetRunStr(run, "PendingEchoUuid").Should().BeNull("эхо опознано: ветка case \"user\" целая");
        await LineRaw(s, run, Event);
        phases.Should().Equal(new[] { "context", "waiting", "done" });
    }

    [Fact]
    public async Task ХвостПродолжения_UserСтрокиНеДаютDone_ПослеСбросаSkip_DoneОдинРаз()
    {
        var (s, phases) = NewSession();
        var run = NewRun();
        await Emit(s, "context");
        SetRun(run, "SkipResults", 1);
        await LineRaw(s, run, Event);          // стрим продолжения — не наш ход
        await LineRaw(s, run, ToolResultLine); // tool_result продолжения — не наш ход
        await LineRaw(s, run, EchoForeign);    // эхо подсаженного task-notification — вход CLI
        phases.Should().Equal(new[] { "context" }, "хвост продолжения не даёт «done»");
        SetRun(run, "SkipResults", 0);
        await LineRaw(s, run, Event);
        phases.Should().Equal(new[] { "context", "done" });
        await LineRaw(s, run, Event);
        phases.Should().Equal(new[] { "context", "done" }, "«done» ровно один раз");
    }

    [Fact]
    public async Task ОбычныйToolResultБезReplay_ПоПрежнемуДаётDone()
    {
        // Граница исключения: без isReplay user-строка — продолжение ответа модели нашего хода
        // (результат её инструмента), статусный ход она гасит корректно — исключать её нельзя.
        var (s, phases) = NewSession();
        var run = NewRun();
        await Emit(s, "context");
        await LineRaw(s, run, ToolResultLine);
        phases.Should().Equal(new[] { "context", "done" });
    }

    // ——— TS-16: щель отмены адаптера: «В очереди» не переживает отменённый ход ———
    // Реанимация/закрытие убивают адаптер под запаркованным на _turnLock ходом: RunTurnAsync по
    // нему не начнётся никогда — ни result, ни exited по этому ходу нет, а их «done» на фронте
    // строку не снял бы и в обычном пути (queued переживает их по keepQueued). Проверка — на
    // уровне адаптера: окно отмены живёт внутри QueueTurnAsync, и мок-адаптер теста очереди его
    // не воспроизводит (_cts — внутренний примитив ClaudeSession, наружу не отдаётся).

    [Fact]
    public async Task ОтменаПодЗапаркованнымХодом_QueuedЗакрываетсяDone()
    {
        var (s, phases) = NewSession();
        // Чужой прогон держит _turnLock: постановка показывает «В очереди» и встаёт на замок —
        // то же состояние отложенной доставки, что бывает по живому ещё предыдущему прогону
        var turnLock = (SemaphoreSlim)TurnLockField.GetValue(s)!;
        turnLock.Wait();
        await s.SendMessageAsync("отменённый ход");
        for (var i = 0; i < 200; i++)
        {
            lock (phases) if (phases.Count > 0) break;
            await Task.Delay(10);
        }
        lock (phases) phases.Should().Equal(new[] { "queued" }, "окно отмены открыто: строка показана, ход ждёт замок");

        // Закрытие/реанимация: DisposeAsync отменяет адаптер под запаркованным ходом —
        // WaitAsync(_cts.Token) бросает, RunTurnAsync не начат никогда
        await s.DisposeAsync();
        // Внутренняя постановка — fire-and-forget (QueueTurnAsync сразу возвращает CompletedTask):
        // её конец ждём по снятию счётчика очереди — finally идёт после «done», поэтому к этому
        // моменту рассылка уже состоялась.
        for (var i = 0; i < 200 && s.HasQueuedTurn; i++) await Task.Delay(10);
        s.HasQueuedTurn.Should().BeFalse("постановка вышла по отмене");

        lock (phases) phases.Should().Equal(new[] { "queued", "done" },
            "отмена между показом «В очереди» и стартом хода обязана снять строку: по этому ходу больше никто её не закроет");
    }
}
