using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Запуск предгейта шага (NC-P1b): чистое дерево до прогона, тот же HEAD после, набор изменённых файлов
public class TaskPregateServiceTests : IDisposable
{
    private const string Sha1 = "1111111111111111111111111111111111111111";
    private const string Sha2 = "2222222222222222222222222222222222222222";

    private sealed class HostEnv : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Development";
        public string ApplicationName { get; set; } = "t";
        public string ContentRootPath { get; set; } = Path.GetTempPath();
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class Reader : IWorktreeHeadReader
    {
        public Queue<string?> Heads { get; } = new();
        public bool? Clean { get; set; } = true;
        public IReadOnlyList<string>? Changed { get; set; } = ["frontend/a.tsx"];
        // Задержка на git-проверке: имитация медленного дерева, чтобы проверить, что потолок
        // прогона идёт ДО них (иначе сумма git + проверки перевалила бы MCP_TOOL_TIMEOUT)
        public TimeSpan Delay { get; set; } = TimeSpan.Zero;
        public string? Head(string worktreePath)
        {
            if (Delay > TimeSpan.Zero) Thread.Sleep(Delay);
            return Heads.Count > 1 ? Heads.Dequeue() : Heads.Peek();
        }
        public bool? IsClean(string worktreePath) => Clean;
        public IReadOnlyList<string>? ChangedFiles(string worktreePath) => Changed;
    }

    private sealed class FakePregate : ITaskPregate
    {
        public PregateRequest? Request { get; private set; }
        public IReadOnlyList<PregateCheckResult> Checks { get; set; } = [new PregateCheckResult("tsc", PregateStatus.Green)];
        public int CeilingSeconds { get; set; } = 540;
        // Ждать своего потолка: прогон возвращается ровно тогда, когда потребитель отменил
        // токен (потолок истёк). Ждать по токену, а не спать фиксированное время: сон
        // растягивал набор и ронял чужой тайминг-гейт.
        public bool WaitCancellation { get; set; }
        // Отказ шва (как у настоящей вертикали TestRuns при оборванном прогоне)
        public string? Refusal { get; set; }
        // Хук середины прогона: в это время боевой pregate-affected.py пишет explain.json —
        // тесты объяснения отбора (В2-G1) пишут его так же — ПОСЛЕ старта предгейта
        public Action? OnRun { get; set; }
        public Task<PregateVerdict> RunAsync(PregateRequest request, CancellationToken ct)
        {
            Request = request;
            OnRun?.Invoke();
            if (WaitCancellation) ct.WaitHandle.WaitOne(TimeSpan.FromSeconds(10));
            return Task.FromResult(Refusal is { } refusal
                ? PregateVerdict.Refused(refusal)
                : new PregateVerdict(Checks));
        }
    }

    private readonly string _dir = Path.Combine(Path.GetTempPath(), "task_pregate_" + Guid.NewGuid().ToString("N"));
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly Reader _reader = new();
    private readonly FakePregate _pregate = new();
    private readonly TaskItem _task;

    public TaskPregateServiceTests()
    {
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
            ["DefaultProjectsPath"] = _dir,
            ["Backup:Path"] = Path.Combine(_dir, "archives"),
            ["Backup:SecretsPath"] = Path.Combine(_dir, "secrets"),
            ["Sandbox:ContainerName"] = "",
        }).Build();
        var users = new UserStore(config, new HostEnv(), NullLogger<UserStore>.Instance);
        var owner = users.Add("pg_" + Guid.NewGuid().ToString("N")[..8], "pwd", "admin");
        _projects = new ProjectManager(config, users, new AppSettingsService(config));
        var root = Path.Combine(_dir, "proj");
        Directory.CreateDirectory(root);
        var project = _projects.Create("п", root, owner.Id, "tester");
        _tasks = new TaskManager(config);
        var epic = _tasks.Create(project.Id, owner.Id, new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
        _task = _tasks.Create(project.Id, owner.Id, new CreateTaskRequest("шаг", FeatureId: epic.Id, Role: TaskRoles.Step,
            StepRef: "B1", WorktreePath: _dir));
        _reader.Heads.Enqueue(Sha1);
    }

    public void Dispose()
    {
        _tasks.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }

    private Task<TaskPregateOutcome> Run() =>
        new TaskPregateService(_tasks, _projects, _reader, _pregate).RunAsync(_task.OwnerId!, _task.Id, "s", CancellationToken.None);

    [Fact]
    public async Task ГрязноеДерево_ПрогонНеНачат_РезультатНеЗаписан()
    {
        _reader.Clean = false;

        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.NotRun);
        outcome.Text.Should().Contain("незакоммиченные");
        _pregate.Request.Should().BeNull("проверки по рабочему дереву не запускались");
        _tasks.GetById(_task.Id)!.Pregate.Should().BeNull();
    }

    [Fact]
    public async Task СтатусДереваНеПрочитан_ПрогонНеНачат()
    {
        _reader.Clean = null;

        (await Run()).Status.Should().Be(TaskPregateStatus.NotRun);
        _pregate.Request.Should().BeNull();
    }

    [Fact]
    public async Task ЧистоеДерево_ПрогонПолучаетИзменённыеФайлы_РезультатПривязанКSha()
    {
        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.Recorded);
        _pregate.Request!.ChangedFiles.Should().Equal("frontend/a.tsx");
        _tasks.GetById(_task.Id)!.Pregate!.Sha.Should().Be(Sha1);
    }

    // Потолок прогона ставится ДО git-проверок дерева: иначе сумма (git + проверки) считалась бы
    // отдельно и могла перевалить MCP_TOOL_TIMEOUT хода. Медленное дерево съедает потолок —
    // проверки тогда уже не запускаются.
    [Fact]
    [Trait("Category", "Slow")]
    public async Task ПотолокИстёкНаGitПроверках_ПроверкиНеЗапускались()
    {
        _pregate.CeilingSeconds = 1;
        _reader.Delay = TimeSpan.FromSeconds(2);

        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.NotRun);
        outcome.Text.Should().Contain("Потолок");
        outcome.Text.Should().Contain("Потолок предгейта 1 с",
            "видимый отказ по потолку обязан называть ПРИМЕНЁННЫЙ потолок: без числа исполнитель "
            + "не отличит исчерпание бюджета от ошибки проверки");
        _pregate.Request.Should().BeNull("проверки не запускались: потолок истёк на git-проверках");
        _tasks.GetById(_task.Id)!.Pregate.Should().BeNull();
    }

    // Потолок потребителя истекает РАНЬШЕ потолка самой вертикали (часы идут до git-проверок
    // дерева): в боевом пути в отказ уходит «предгейт остановлен», и без числа исполнитель
    // не отличил бы исчерпание потолка от ошибки проверки. Отказ называет применённый потолок.
    [Fact]
    public async Task ПотолокИстёкВоВремяПрогона_ОтказНазываетПотолок()
    {
        _pregate.CeilingSeconds = 1;
        _pregate.WaitCancellation = true;
        _pregate.Refusal = "Предгейт остановлен (потолок предгейта — 1 с).";

        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.NotRun);
        outcome.Text.Should().Contain("Потолок предгейта 1 с",
            "видимый отказ по потолку обязан называть ПРИМЕНЁННЫЙ потолок");
        _tasks.GetById(_task.Id)!.Pregate.Should().BeNull("потолок истёк — результат не записывается");
    }

    // Потолок из шва — чужая реализация: значение вне (0; 540] в CancelAfter не годится
    // (0 — мгновенный отказ, отрицательное — исключение на ручке, больше MCP_TOOL_TIMEOUT —
    // нарушение инварианта «ответ модели должен успеть уйти»). Чистится на границе шва.
    // Задержка на git-проверке делает отказ мгновенным потолком детерминированным.
    [Theory]
    [InlineData(0)]
    [InlineData(-5)]
    public async Task МусорныйПотолокИзШва_ПрогонНеПадает(int ceilingSeconds)
    {
        _pregate.CeilingSeconds = ceilingSeconds;
        _reader.Delay = TimeSpan.FromMilliseconds(200);

        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.Recorded,
            "потолок из шва чистится на границе: прогон идёт, а не отменяется и не роняет ручку");
        _pregate.Request.Should().NotBeNull("проверки запустились: потолок не сорвал прогон");
    }

    // Правило границы целиком — тут: допустимое значение как есть, мусор — безопасный потолок.
    // Ожидаемый потолок берём из константы, а не вписываем числом: смена MaxSeconds не должна
    // ронять набор красным «неявно» (без объяснения, что именно изменилось).
    [Theory]
    [InlineData(1, 1)]
    [InlineData(PregateCeiling.MaxSeconds, PregateCeiling.MaxSeconds)]
    [InlineData(0, PregateCeiling.MaxSeconds)]
    [InlineData(-1, PregateCeiling.MaxSeconds)]
    [InlineData(PregateCeiling.MaxSeconds + 1, PregateCeiling.MaxSeconds)]
    public void ПотолокЧиститсяНаГраницеШва(int given, int expected)
    {
        PregateCeiling.Sanitize(given).Should().Be(expected);
    }


    [Fact]
    public async Task HeadСменилсяВоВремяПрогона_РезультатНеЗаписан()
    {
        _reader.Heads.Enqueue(Sha2);

        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.NotRun);
        outcome.Text.Should().Contain("сменился");
        _tasks.GetById(_task.Id)!.Pregate.Should().BeNull();
    }

    [Fact]
    public async Task ВсеПроверкиПропущены_ИзмененияВнеЗон_NotRunЗаписан()
    {
        _reader.Changed = ["docs/заметка.md"];
        _pregate.Checks =
        [
            new PregateCheckResult("tsc", PregateStatus.Skipped, "изменения не касаются проверки"),
            new PregateCheckResult("build", PregateStatus.Skipped, "изменения не касаются проверки"),
        ];

        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.Recorded);
        outcome.Text.Should().Contain("NotRun");
        var record = _tasks.GetById(_task.Id)!.Pregate!;
        record.Summary.Should().Contain("NotRun");
        record.NothingApplicable.Should().BeTrue();
        record.Green.Should().BeFalse();
        _tasks.Update(_task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done), isAgentCall: true)!
            .Status.Should().Be(TaskItemStatus.Done);
    }

    [Fact]
    public async Task ПроверкаБезЗамера_ЗелёныйНеЗаписывается_ПроверкаЗелёная_НеСпасает()
    {
        _pregate.Checks =
        [
            new PregateCheckResult("tsc", PregateStatus.Green),
            new PregateCheckResult("ui_probe 360/1280", PregateStatus.NotRun, "адрес стенда (Origin) не задан в конфиге Pregate"),
        ];

        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.NotRun);
        outcome.Text.Should().Contain("ui_probe 360/1280").And.Contain("Origin").And.Contain("результат не записан");
        _tasks.GetById(_task.Id)!.Pregate.Should().BeNull();
    }

    [Fact]
    public async Task КрасноеПерекрываетБезЗамера_КрасныйЗаписывается()
    {
        _pregate.Checks =
        [
            new PregateCheckResult("tsc", PregateStatus.Red, "error TS2322"),
            new PregateCheckResult("ui_probe", PregateStatus.NotRun, "Origin не задан"),
        ];

        (await Run()).Status.Should().Be(TaskPregateStatus.Recorded);
        _tasks.GetById(_task.Id)!.Pregate!.Green.Should().BeFalse();
    }

    [Fact]
    public async Task ПослеДвухКрасныхПодряд_ПредгейтЗапускаетсяСнова()
    {
        _pregate.Checks = [new PregateCheckResult("tsc", PregateStatus.Red, "error TS2322")];
        await Run();
        await Run();
        _tasks.GetById(_task.Id)!.Pregate!.RedStreak.Should().Be(2);

        _pregate.Checks = [new PregateCheckResult("tsc", PregateStatus.Green)];
        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.Recorded, "третьего отказа «серия исчерпана» больше нет");
        _tasks.GetById(_task.Id)!.Pregate!.Green.Should().BeTrue();
    }

    // Эскалация после второго красного — одна точка, серверная (PregateEscalated → ReportUpAsync).
    // Текст вердикта не велит исполнителю звать chats_report_up: тогда красный предгейт
    // эскалировался бы дважды (сервером и исполнителем).
    [Fact]
    public async Task ВторойКрасныйПодряд_ТекстНеВелитЭскалироватьСамому()
    {
        _pregate.Checks = [new PregateCheckResult("tsc", PregateStatus.Red, "error TS2322")];
        await Run();

        var outcome = await Run();

        outcome.Text.Should().Contain("Второй красный подряд");
        outcome.Text.Should().NotContain("chats_report_up",
            "эскалация серверная: ещё и призыв исполнителю звать её — эскалация в двух точках");
    }

    // Неприменимость («нет файла в этом дереве») — не красное: серия не растёт, эскалации нет
    [Fact]
    public async Task НетФайлаВДереве_NotRunНеРаститКраснуюСерию()
    {
        _pregate.Checks = [new PregateCheckResult("tsc", PregateStatus.Red, "error TS2322")];
        await Run();
        _tasks.GetById(_task.Id)!.Pregate!.RedStreak.Should().Be(1);

        _pregate.Checks = [new PregateCheckResult("быстрые тесты", PregateStatus.NotRun, "нет файла scripts/test-shards.py в этом дереве")];
        var outcome = await Run();

        outcome.Status.Should().Be(TaskPregateStatus.NotRun);
        outcome.Text.Should().Contain("нет файла scripts/test-shards.py");
        outcome.Text.Should().NotContain("Второй красный подряд");
        _tasks.GetById(_task.Id)!.Pregate!.RedStreak.Should().Be(1, "NotRun не записывается и не доводит серию до MaxRedStreak");
    }

    [Fact]
    public async Task ЧастьПроверокПропущенаАЧастьЗелёная_ЗелёныйЗаписывается()
    {
        _pregate.Checks =
        [
            new PregateCheckResult("tsc", PregateStatus.Skipped, "x"),
            new PregateCheckResult("build", PregateStatus.Green),
        ];

        (await Run()).Status.Should().Be(TaskPregateStatus.Recorded);
        _tasks.GetById(_task.Id)!.Pregate!.Green.Should().BeTrue();
    }

    [Fact]
    public async Task ВыполненнаяПроверка_ВКарточкеДлительность_ПропущеннаяБезНеё()
    {
        _pregate.Checks =
        [
            new PregateCheckResult("tsc", PregateStatus.Skipped, "изменения не касаются проверки"),
            new PregateCheckResult("build", PregateStatus.Green, ElapsedSeconds: 41.2),
            new PregateCheckResult("быстрые тесты", PregateStatus.Red, "код выхода 1", ElapsedSeconds: 0.3),
        ];

        var text = (await Run()).Text;

        text.Should().Contain("✓ build — 42 с").And.Contain("✗ быстрые тесты — 1 с: код выхода 1");
        text.Should().Contain("– tsc: изменения").And.NotContain("tsc —");
    }

    [Fact]
    public async Task ПустойНаборПроверок_NothingApplicableБезGreen()
    {
        _pregate.Checks = [];

        (await Run()).Status.Should().Be(TaskPregateStatus.Recorded);
        var record = _tasks.GetById(_task.Id)!.Pregate!;
        record.Green.Should().BeFalse();
        record.NothingApplicable.Should().BeTrue();
    }

    [Fact]
    public async Task МаршрутыИзПостановки_ПередаютсяВПрогон()
    {
        _tasks.Update(_task.Id, new UpdateTaskRequest(Description: "Сделать.\nUI-маршруты: /#/ui-kit, /#/features\nконец"));

        await Run();

        _pregate.Request!.UiRoutes.Should().Equal("/#/ui-kit", "/#/features");
    }

    [Fact]
    public void РазборМаршрутов_ТолькоПослеМаркера()
    {
        PregateRules.UiRoutes("UI-маршруты: /a, /b ,, /c").Should().Equal("/a", "/b", "/c");
        PregateRules.UiRoutes("пишем про /#/ui-kit без маркера").Should().BeEmpty();
        PregateRules.UiRoutes("UI-маркеры: /a").Should().BeEmpty("имя маркера точное");
        PregateRules.UiRoutes(null).Should().BeEmpty();
    }

    // --- объяснение отбора (В2-G1) ---

    // Путь объяснения отбора в дереве шага — тот же, что читает ExplainBlock
    private string ExplainPath => Path.Combine(_dir, ".cc-attachments", "pregate", "explain.json");

    private void WriteExplain(string json, double? ageSeconds = null)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(ExplainPath)!);
        File.WriteAllText(ExplainPath, json);
        // mtime задаём явно: у coarse-часов ядра mtime записи может отставать от UtcNow
        // до тика (~4 мс), а боевой файл пишется скриптом через секунды после старта —
        // «свежий» в тесте значит «позже старта на величину больше зазора»
        if (ageSeconds is { } age)
            File.SetLastWriteTimeUtc(ExplainPath, DateTime.UtcNow - TimeSpan.FromSeconds(age));
        else
            File.SetLastWriteTimeUtc(ExplainPath, DateTime.UtcNow + TimeSpan.FromSeconds(2));
    }

    // Свежий файл с двумя проектами: файл пишется ВНУТРИ прогона (OnRun) — как боевой
    // pregate-affected.py пишет его во время проверок build/fast, после старта предгейта
    private const string ExplainJson = "{\"base\": \"a1b2\", \"fallback\": null, \"projects\": [" +
        "{\"path\": \"backend/A.Tests.csproj\", \"reasons\": [{\"file\": \"backend/A/Calc.cs\", \"rule\": \"own\"}]}," +
        "{\"path\": \"backend/B.Tests.csproj\", \"reasons\": [{\"file\": \"backend/B/X.cs\", \"rule\": \"graph\"}]}]}";

    [Fact]
    public async Task СвежийExplain_ВКарточкеУровеньL0ЧислоИПеречень()
    {
        _pregate.OnRun = () => WriteExplain(ExplainJson);

        await Run();

        var record = _tasks.GetById(_task.Id)!.Pregate!;
        record.Summary.Should().Contain("Уровень: L0")
            .And.Contain("Затронуто тест-проектов: 2")
            .And.Contain("backend/A.Tests.csproj ← backend/A/Calc.cs (own)")
            .And.Contain("backend/B.Tests.csproj ← backend/B/X.cs (graph)")
            .And.NotContain("Фолбэк");
    }

    [Fact]
    public async Task ExplainСФолбэком_ПричинаВКарточке()
    {
        _pregate.OnRun = () => WriteExplain("""{"base": null, "fallback": "изменён Core (контракты) backend/Core/C.cs", "projects": []}""");

        await Run();

        _tasks.GetById(_task.Id)!.Pregate!.Summary.Should()
            .Contain("Затронуто тест-проектов: 0 (сужения не было — фолбэк)")
            .And.Contain("Фолбэк: изменён Core (контракты) backend/Core/C.cs");
    }

    [Fact]
    public async Task НетФайлаExplain_Недоступно_ВердиктПрежний()
    {
        await Run();

        var record = _tasks.GetById(_task.Id)!.Pregate!;
        record.Summary.Should().Contain(TaskPregateService.ExplainUnavailable);
        record.Green.Should().BeTrue("вердикт не меняется от отсутствия объяснения");
    }

    [Fact]
    public async Task БитыйJson_Недоступно()
    {
        _pregate.OnRun = () => WriteExplain("{не json");

        await Run();

        _tasks.GetById(_task.Id)!.Pregate!.Summary.Should().Contain(TaskPregateService.ExplainUnavailable);
    }

    // JSON валиден, но структуры нет: ключа projects нет, projects: null или projects объектом.
    // Раньше projects!.Count на JSON без массива бросал NRE: «!» подавляет только анализ, не
    // runtime-проверку, а вызов ExplainBlock стоит до RecordPregate — предгейт падал исключением
    // вместо «объяснение отбора недоступно», вердикт не записывался вовсе (R-В2-G1)
    [Theory]
    [InlineData("{}")]
    [InlineData("{\"projects\": null}")]
    [InlineData("{\"projects\": {}}")]
    public async Task ExplainБезМассиваProjects_Недоступно_ВердиктПрежний(string json)
    {
        _pregate.OnRun = () => WriteExplain(json);

        await Run();

        var record = _tasks.GetById(_task.Id)!.Pregate!;
        record.Summary.Should().Contain(TaskPregateService.ExplainUnavailable);
        record.Green.Should().BeTrue("вердикт прежний — объяснение на него не влияет");
    }

    // Файл от прошлого предгейта: записан ДО старта текущего — по mtime отсекается,
    // иначе карточка показывала бы набор проверок чужого прогона
    [Fact]
    public async Task УстаревшийExplain_Недоступно()
    {
        WriteExplain(ExplainJson, ageSeconds: 60);

        await Run();

        _tasks.GetById(_task.Id)!.Pregate!.Summary.Should().Contain(TaskPregateService.ExplainUnavailable);
    }

    [Fact]
    public async Task Больше10Проектов_ДесятьСтрокИХвост()
    {
        var projects = string.Join(", ", Enumerable.Range(0, 12).Select(i =>
            $$"""{"path": "backend/P{{i}}.Tests.csproj", "reasons": [{"file": "backend/P{{i}}/X.cs", "rule": "own"}]}"""));
        _pregate.OnRun = () => WriteExplain($$"""{"base": null, "fallback": null, "projects": [{{projects}}]}""");

        await Run();

        var summary = _tasks.GetById(_task.Id)!.Pregate!.Summary;
        summary.Should().Contain("Затронуто тест-проектов: 12")
            .And.Contain("…и ещё 2 проектов без перечисления");
        summary.Split('\n').Count(line => line.Contains("←")).Should().Be(10,
            "перечисление — до 10 строк «проект ← файл (правило)»");
    }
}
