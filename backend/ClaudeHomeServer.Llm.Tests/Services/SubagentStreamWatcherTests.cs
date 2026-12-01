using System.Text.Json;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Turn;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// SubagentStreamWatcher поллит транскрипты сабагентов и эмитит паспорта прогонов.
// Тесты ниже проверяют два ключевых сценария:
// 1. Чаты под ProfilesRoot (profiles/{key}/projects/…) — ватчер находит папку
// 2. Старые файлы без новых строк не забивают журнал нулевыми паспортами
//
// sessionId уникален НА КАЖДЫЙ тест: фолбэк-поиск ватчера ищет папку по id сессии,
// и общая константа позволяла одному тесту найти папку другого через утёкший в
// статический TranscriptRoots._extraRoots корень (в проде id сессии уникален —
// сессия живёт ровно в одном проекте)
public class SubagentStreamWatcherTests : IDisposable
{
    // Временный корень ProfilesRoot для теста — изолирован от реального профиля
    private readonly string _profilesRoot;
    private readonly string _sessionId = "sess-" + Guid.NewGuid().ToString("N");
    private readonly List<SubagentRunPassport> _passports = new();
    // Шина событий хода: подписка на subagent/completed собирает паспорта в _passports
    // (тот же сценарий, что раньше через runSink).
    private readonly TurnEventBus _events = new();
    private int _messageCount;
    // Первый паспорт, опубликованный через шину: тест ждёт его, а не опрашивает счётчик
    private readonly TaskCompletionSource _passportSeen = new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(10);
    // Пауза поллинга в тестах: дефолт продукта 1,5 с, тест ждёт событие ScanCompleted
    private static readonly TimeSpan TestPoll = TimeSpan.FromMilliseconds(20);

    public SubagentStreamWatcherTests()
    {
        _profilesRoot = Path.Combine(Path.GetTempPath(), "claude-profiles-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_profilesRoot);
        // subagent/completed → собираем паспорта в _passports. Подписка одна на класс —
        // ватчер публикует через шину, тест проверяет накопитель.
        _events.OnNotification<SubagentRunCompleted>(e =>
        {
            lock (_passports) _passports.Add(e.Passport);
            _passportSeen.TrySetResult();
            return Task.CompletedTask;
        });
    }

    public void Dispose()
    {
        if (Directory.Exists(_profilesRoot))
            Directory.Delete(_profilesRoot, recursive: true);
    }

    // Создаёт структуру папок профиля с транскриптом сабагента
    private (string cwd, string agentFile) SetupProfileSubagent(string profileKey, string sessionId, string agentId,
        string? cwd = null, params string[] transcriptLines)
    {
        // cwd — АБСОЛЮТНЫЙ путь проекта, как его передаёт продукт (RootPath); flat-имя
        // папки ватчер вычисляет заменой не-алфанумерических символов на '-'
        var actualCwd = cwd ?? Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
        var flat = string.Concat(actualCwd.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-'));
        var subagentsDir = Path.Combine(_profilesRoot, profileKey, "projects", flat, sessionId, "subagents");
        Directory.CreateDirectory(subagentsDir);

        var agentFile = Path.Combine(subagentsDir, $"agent-{agentId}.jsonl");
        File.WriteAllLines(agentFile, transcriptLines);

        // meta.json с toolUseId
        var toolUseId = "toolu_" + Guid.NewGuid().ToString("N");
        var metaFile = Path.Combine(subagentsDir, $"agent-{agentId}.meta.json");
        File.WriteAllText(metaFile, string.Format("{{\"toolUseId\":\"{0}\",\"agentType\":\"mark\",\"description\":\"Тестовый агент\"}}", toolUseId));

        return (actualCwd, agentFile);
    }

    private static string Json(string withSingleQuotes) => withSingleQuotes.Replace('\'', '"');

    // Ждать СОБЫТИЕ, а не паузу: count полных сканов цикла поллинга после подписки. Два скана
    // после записи на диск гарантируют, что хотя бы один начался уже после неё
    private static Task ScansAsync(SubagentStreamWatcher watcher, int count = 2)
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var left = count;
        watcher.ScanCompleted += () => { if (Interlocked.Decrement(ref left) == 0) done.TrySetResult(); };
        return done.Task.WaitAsync(Wait);
    }

    private Task PassportAsync() => _passportSeen.Task.WaitAsync(Wait);

    private static string Prompt(string ts, string text)
    {
        var json = string.Format("{{'type':'user','timestamp':'{0}','message':{{'role':'user','content':'{1}'}}}}", ts, text);
        return Json(json);
    }

    private static string ToolCall(string ts, string tool)
    {
        var json = "{'type':'assistant','timestamp':'" + ts + "','message':{'role':'assistant'," +
            "'model':'claude-opus-5','stop_reason':'tool_use'," +
            "'usage':{'input_tokens':10,'cache_read_input_tokens':1000,'cache_creation_input_tokens':0,'output_tokens':100}," +
            "'content':[{'type':'tool_use','name':'" + tool + "','input':{}}]}}";
        return Json(json);
    }

    private static string Report(string ts)
    {
        var json = "{'type':'assistant','timestamp':'" + ts + "','message':{'role':'assistant'," +
            "'model':'claude-opus-5','stop_reason':'end_turn'," +
            "'usage':{'input_tokens':2,'cache_read_input_tokens':2000,'cache_creation_input_tokens':50,'output_tokens':500}," +
            "'content':[{'type':'text','text':'Готово'}]}}";
        return Json(json);
    }

    [Fact]
    public async Task ProfilesRoot_ВатчерНаходитПапкуИПарсит()
    {
        // Устанавливаем ProfilesRoot перед созданием ватчера
        var originalProfilesRoot = TranscriptRoots.ProfilesRoot;
        TranscriptRoots.ProfilesRoot = _profilesRoot;

        try
        {
            // Arrange: создаём ватчер ПЕРЕД созданием транскрипта (новый агент текущего хода)
            // Используем конкретный cwd, но файлы создадим ПОСЛЕ старта
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            var watcher = new SubagentStreamWatcher(cwd, _sessionId,
                msg => { _messageCount++; return Task.CompletedTask; },
                events: _events, profilesRoot: _profilesRoot);
            watcher.PollInterval = TestPoll;
            watcher.Start();

            // Создаём структуру под ProfilesRoot ПОСЛЕ старта ватчера
            var (_, _) = SetupProfileSubagent("sub-test", _sessionId, "agent1", cwd,
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                ToolCall("2026-08-22T10:00:10.000Z", "Read"),
                Report("2026-08-22T10:00:20.000Z"));

            // Ждём, пока ватчер прочитает транскрипт; паспорт отдаёт Dispose
            await ScansAsync(watcher);

            watcher.Dispose();

            // Assert: ватчер нашёл папку и прочитал транскрипт
            _passports.Should().HaveCount(1, "должен быть один паспорт агента");
            var passport = _passports[0];
            passport.AgentId.Should().Be("agent1");
            passport.ToolUses.Should().Be(1);
            passport.AssistantMessages.Should().Be(2);
            passport.Prompts.Should().Be(1);
            passport.LastStopReason.Should().Be("end_turn");
            passport.Truncated.Should().BeFalse();
        }
        finally
        {
            TranscriptRoots.ProfilesRoot = originalProfilesRoot;
        }
    }

    [Fact]
    public async Task СтарыйФайл_БезНовыхСтрок_ПаспортНеПишется()
    {
        // Arrange: создаём БОГАТЫЙ файл агента ДО старта ватчера (Prompt + ToolCall + Report)
        var (cwd, _) = SetupProfileSubagent("sub-test", _sessionId, "agent-old",
            Prompt("2026-08-22T10:00:00.000Z", "Задача"),
            ToolCall("2026-08-22T10:00:10.000Z", "Bash"),
            Report("2026-08-22T10:00:20.000Z"));

        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            // Act: запускаем ватчер, но новых строк нет
            var watcher = new SubagentStreamWatcher(cwd, _sessionId,
                msg => Task.CompletedTask,
                events: _events, profilesRoot: _profilesRoot);
            watcher.PollInterval = TestPoll;
            watcher.Start();
            await ScansAsync(watcher); // пара тиков поллинга, новых строк нет
            watcher.Dispose();

            // Assert: паспорт не должен быть записан — файл был старым без новой активности
            _passports.Should().BeEmpty("старый файл без активности не даёт паспорта");
        }
        finally
        {
            TranscriptRoots.ProfilesRoot = null;
        }
    }

    [Fact]
    public async Task СтарыйФайл_СНовымиСтроками_ПаспортПишется()
    {
        // Arrange: создаём БОГАТЫЙ файл с базовым содержимым ДО старта ватчера
        var (cwd, agentFile) = SetupProfileSubagent("sub-test", _sessionId, "agent-new",
            Prompt("2026-08-22T10:00:00.000Z", "Задача"),
            ToolCall("2026-08-22T10:00:10.000Z", "Bash"),
            Report("2026-08-22T10:00:20.000Z"));

        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            // Act: стартуем ватчер, затем дописываем строки
            var watcher = new SubagentStreamWatcher(cwd, _sessionId,
                msg => { _messageCount++; return Task.CompletedTask; },
                events: _events, profilesRoot: _profilesRoot);
            watcher.PollInterval = TestPoll;
            watcher.Start();

            // Дописываем строки после старта: офсеты старых Start выставил синхронно
            File.AppendAllText(agentFile, ToolCall("2026-08-22T10:00:30.000Z", "Read") + "\n");

            // Ждём, пока ватчер прочитает новые строки
            await ScansAsync(watcher);

            watcher.Dispose();

            // Assert: паспорт должен быть записан — были новые строки
            _passports.Should().HaveCount(1);
            var passport = _passports[0];
            passport.AgentId.Should().Be("agent-new");
            passport.ToolUses.Should().BeGreaterThan(0);
            passport.ContextTokens.Should().BeGreaterThan(0);
        }
        finally
        {
            TranscriptRoots.ProfilesRoot = null;
        }
    }

    // ─── Дебаунс детектора обрыва на bg_done ─────────────────────────────────
    // Событие bg_agent_done приходит РАНЬШЕ, чем финальный отчёт агента доезжает до
    // agent-*.jsonl (медиана дозаписи 2.6 с): хвост на момент сигнала кончается tool_use,
    // и без паузы паспорт ложно помечался оборванным. Ватчер обязан выждать, перечитать
    // хвост и эмитить паспорт один раз — штатный, если end_turn доехал.

    private static string ToolUseIdOf(string agentFile)
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.ChangeExtension(agentFile, ".meta.json")));
        return doc.RootElement.GetProperty("toolUseId").GetString()!;
    }

    [Fact]
    public async Task BgDone_ФиналДоезжаетПозжеСигнала_ПаспортШтатныйИОдинРаз()
    {
        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            // Перепроверка ждёт не паузу, а сигнал теста «финал дописан» — как в проде, где
            // дозапись укладывается в окно перепроверки
            var appended = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var watcher = new SubagentStreamWatcher(cwd, _sessionId, _ => Task.CompletedTask,
                events: _events, profilesRoot: _profilesRoot)
            {
                RecheckDelay = (_, ct) => appended.Task.WaitAsync(ct),
            };
            // Start не зовём: FinalizeAsync дренирует сам, без цикла поллинга тест детерминирован
            var (_, agentFile) = SetupProfileSubagent("sub-test", _sessionId, "agent-late", cwd,
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                ToolCall("2026-08-22T10:00:10.000Z", "Bash"));

            await watcher.FinalizeAsync([ToolUseIdOf(agentFile)], "bg_done");
            // Хвост — tool_use, но паспорт НЕ эмитится сразу: эмиссия отложена до перепроверки
            _passports.Should().BeEmpty("обрыв на bg_done объявляется только после перепроверки");

            // Финальный отчёт доезжает до транскрипта после сигнала — как в проде
            File.AppendAllText(agentFile, Report("2026-08-22T10:00:20.000Z") + "\n");
            appended.TrySetResult();

            // Перепроверка публикует паспорт через шину — ждём событие паспорта
            await PassportAsync();
            _passports.Should().HaveCount(1);
            _passports[0].Truncated.Should().BeFalse("end_turn доехал — обрыв опровергнут");
            _passports[0].LastStopReason.Should().Be("end_turn");
            _passports[0].FinishedBy.Should().Be("bg_done");

            // Dispose не задваивает паспорт: новой активности после перепроверки не было
            watcher.Dispose();
            _passports.Should().HaveCount(1);
        }
        finally { TranscriptRoots.ProfilesRoot = null; }
    }

    [Fact]
    public async Task BgDone_ФиналТакИНеДоехал_ПаспортОборванныйПослеПерепроверки()
    {
        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            var watcher = new SubagentStreamWatcher(cwd, _sessionId, _ => Task.CompletedTask,
                events: _events, profilesRoot: _profilesRoot)
            {
                BgDoneRecheckDelay = TimeSpan.FromMilliseconds(100),
            };
            var (_, agentFile) = SetupProfileSubagent("sub-test", _sessionId, "agent-cut", cwd,
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                ToolCall("2026-08-22T10:00:10.000Z", "Bash"));

            await watcher.FinalizeAsync([ToolUseIdOf(agentFile)], "bg_done");
            _passports.Should().BeEmpty();

            await PassportAsync();
            _passports.Should().HaveCount(1, "паспорт с bg_done и обрывом эмитится один раз");
            _passports[0].Truncated.Should().BeTrue("end_turn не появился — обрыв настоящий");
            _passports[0].FinishedBy.Should().Be("bg_done");

            watcher.Dispose();
            _passports.Should().HaveCount(1);
        }
        finally { TranscriptRoots.ProfilesRoot = null; }
    }

    [Fact]
    public async Task BgDone_ФиналДоехалПослеПерепроверки_УходитОпровержение()
    {
        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            var watcher = new SubagentStreamWatcher(cwd, _sessionId, _ => Task.CompletedTask,
                events: _events, profilesRoot: _profilesRoot)
            {
                BgDoneRecheckDelay = TimeSpan.FromMilliseconds(100),
            };
            var (_, agentFile) = SetupProfileSubagent("sub-test", _sessionId, "agent-slow", cwd,
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                ToolCall("2026-08-22T10:00:10.000Z", "Bash"));

            await watcher.FinalizeAsync([ToolUseIdOf(agentFile)], "bg_done");
            await PassportAsync();
            _passports.Should().ContainSingle().Which.Truncated.Should().BeTrue();

            // Хвост дозаписи длиннее окна перепроверки: финал доехал уже после оборванного
            // паспорта — очередной скан обязан отдать опровержение тем же finishedBy
            File.AppendAllText(agentFile, Report("2026-08-22T10:00:40.000Z") + "\n");
            await watcher.DrainAsync();

            _passports.Should().HaveCount(2);
            _passports[1].Truncated.Should().BeFalse();
            _passports[1].FinishedBy.Should().Be("bg_done");

            watcher.Dispose();
            _passports.Should().HaveCount(2, "Dispose без новой активности паспорт не задваивает");
        }
        finally { TranscriptRoots.ProfilesRoot = null; }
    }

    // Дельта drain (CP2-00, вердикт a2026082/M4): снятие отдаёт дельту за ход, а не накопительные
    // счётчики за жизнь ватчера — иначе same-process ходы удваивали метрику. Нули после снятия
    // и без drain'а — настоящий ноль, не «не замерено» (то различает ClaudeSession.GetTurnDrainStats).
    [Fact]
    public async Task TakeDrainDelta_ДельтыАНеНакопительные_СнятиеОбнуляет()
    {
        var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
        using var watcher = new SubagentStreamWatcher(cwd, _sessionId, _ => Task.CompletedTask,
            events: _events, profilesRoot: _profilesRoot);

        // Ход без drain'а — настоящий ноль
        watcher.TakeDrainDelta().Should().Be((0, 0L));

        await watcher.DrainAsync();
        await watcher.DrainAsync();
        var delta = watcher.TakeDrainDelta();
        delta.Calls.Should().Be(2, "дельта за ход, а не накопительные счётчики за жизнь ватчера");
        delta.MsTotal.Should().BeGreaterThanOrEqualTo(0);

        // Повторное снятие — нули: снятые значения обнулены, остаток параллельного drain'а
        // уезжает в следующий ход (как у TakeWritePhaseDelta)
        watcher.TakeDrainDelta().Should().Be((0, 0L));
    }

    [Fact]
    public async Task BgDone_ВатчерУмерРаньшеПерепроверки_ПаспортОтдаётDisposeОдинРаз()
    {
        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            var watcher = new SubagentStreamWatcher(cwd, _sessionId, _ => Task.CompletedTask,
                events: _events, profilesRoot: _profilesRoot);
            // BgDoneRecheckDelay остаётся дефолтным (10 с) — перепроверка заведомо не успевает
            var (_, agentFile) = SetupProfileSubagent("sub-test", _sessionId, "agent-dispose", cwd,
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                ToolCall("2026-08-22T10:00:10.000Z", "Bash"));

            await watcher.FinalizeAsync([ToolUseIdOf(agentFile)], "bg_done");
            _passports.Should().BeEmpty();

            // Ход закончился, ватчер умирает до перепроверки: паспорт обязан уйти финальной
            // эмиссией Dispose, а отменённая перепроверка — не эмитить второй. Закрыт он как
            // bg_done — продукт уже объявил результат агента: с run_end SessionManager не звал
            // бы NoteTruncatedBgAgent, и реальный обрыв ждал бы result, который уже прошёл
            watcher.Dispose();
            _passports.Should().HaveCount(1);
            _passports[0].FinishedBy.Should().Be("bg_done");
            _passports[0].Truncated.Should().BeTrue();
        }
        finally { TranscriptRoots.ProfilesRoot = null; }
    }

    // ─── Причина конца прогона: «убит прерыванием» vs «обычная смерть» ──────
    // Один и тот же tool_use-хвост у паспорта раньше маскировал оба класса под run_end —
    // координатор не мог отличить «агент замолчал сам» от «его убили прерыванием».
    // ClaudeSession перед Dispose ватчера ставит RunEndReason = "interrupted"; в Дефолт
    // она "run_end". Ветка bg_done этим полем не управляется.

    [Fact]
    public async Task ОбычныйКонец_RunEndПоУмолчанию()
    {
        // Без FinalizeAsync и без MarkRunInterrupted: путь Dispose идёт через дефолт
        // причины конца прогона. FeedCall должен быть true — иначе Dispose пропустит файл.
        // Файл создаём ПОСЛЕ Start (как в проде — стартующий ватчер видит свежий транскрипт):
        // иначе Start выставлял бы офсет до конца существующего файла, и Dispose видел бы
        // его как «старый без новых строк».
        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            var seen = 0;
            var watcher = new SubagentStreamWatcher(cwd, _sessionId,
                _ => { seen++; return Task.CompletedTask; },
                events: _events, profilesRoot: _profilesRoot);
            watcher.PollInterval = TestPoll;
            watcher.Start();
            SetupProfileSubagent("sub-test", _sessionId, "agent-end", cwd,
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                ToolCall("2026-08-22T10:00:10.000Z", "Bash"));
            await ScansAsync(watcher);
            watcher.Dispose();

            _passports.Should().HaveCount(1);
            _passports[0].FinishedBy.Should().Be("run_end",
                "без MarkRunInterrupted причина конца прогона — дефолтная run_end");
        }
        finally { TranscriptRoots.ProfilesRoot = null; }
    }

    [Fact]
    public async Task ПрерванныйХод_ПаспортInterrutpted()
    {
        // ClaudeSession перед Dispose ватчера ставит MarkRunInterrupted — паспорт
        // должен уйти с FinishedBy = "interrupted", ровно отличаясь от обычной смерти.
        // Файл — после Start, чтобы ватчер увидел новые строки.
        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            var seen = 0;
            var watcher = new SubagentStreamWatcher(cwd, _sessionId,
                _ => { seen++; return Task.CompletedTask; },
                events: _events, profilesRoot: _profilesRoot);
            watcher.PollInterval = TestPoll;
            watcher.Start();
            SetupProfileSubagent("sub-test", _sessionId, "agent-killed", cwd,
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                ToolCall("2026-08-22T10:00:10.000Z", "Bash"));
            await ScansAsync(watcher);
            // ClaudeSession ст.3358/3837/4881: перед Dispose ватчера выставляется
            // RunEndReason = "interrupted", если ход убит пользовательским прерыванием
            watcher.MarkRunInterrupted();
            watcher.Dispose();

            _passports.Should().HaveCount(1);
            _passports[0].FinishedBy.Should().Be("interrupted",
                "прерванный ход обязан отличаться от обычной смерти прогона");
            _passports[0].Truncated.Should().BeTrue();
            // Класс НЕ попадает в фоновые: иначе SessionManager погонит NoteTruncatedBgAgent
            // и счётчик MaxSubagentNudges будет расходоваться на закономерном прерывании
            _passports[0].FinishedInBackground.Should().BeFalse();
        }
        finally { TranscriptRoots.ProfilesRoot = null; }
    }

    [Fact]
    public async Task BgDoneПрерванПользователем_ВсёРавноBgDone()
    {
        // bg_done — финал фонового агента по сигналу CLI; MarkRunInterrupted НЕ должен
        // перебивать эту ветку. Прерывание хода координатора не меняет класс фонового
        // агента, потому что для фона он уже завершён.
        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            var watcher = new SubagentStreamWatcher(cwd, _sessionId, _ => Task.CompletedTask,
                events: _events, profilesRoot: _profilesRoot)
            {
                BgDoneRecheckDelay = TimeSpan.FromMilliseconds(100),
            };
            var (_, agentFile) = SetupProfileSubagent("sub-test", _sessionId, "agent-bg-killed", cwd,
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                ToolCall("2026-08-22T10:00:10.000Z", "Bash"));

            await watcher.FinalizeAsync([ToolUseIdOf(agentFile)], "bg_done");
            // Симулируем: пока шла перепроверка, координатор был убит — MarkRunInterrupted
            // дёргается ДО Dispose, но bg_done перебивает его в эмиссии
            watcher.MarkRunInterrupted();
            await PassportAsync();
            watcher.Dispose();

            _passports.Should().HaveCount(1);
            _passports[0].FinishedBy.Should().Be("bg_done",
                "bg_done-ветка эмитится как bg_done даже при MarkRunInterrupted");
        }
        finally { TranscriptRoots.ProfilesRoot = null; }
    }

    // ─── «Свой» профиль первым ───────────────────────────────────────────────
    // Папка сессии живёт сразу в нескольких профилях, когда у чата были фолбэк-ходы через
    // другие провайдеры; перебор в порядке ФС находил первую попавшуюся — старую копию без
    // новых строк, и ватчер молчал весь день (чат 95926c09: 6 обрывов, 0 паспортов).

    [Fact]
    public async Task PreferredConfigRoot_ПапкаСессииВДвухПрофилях_ЧитаетСвой()
    {
        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            // «Чужой» профиль — первым в порядке ФС (имя «a-…»), со старым транскриптом
            SetupProfileSubagent("a-alien", _sessionId, "agent-alien", cwd,
                Prompt("2026-08-22T09:00:00.000Z", "Старая задача"),
                Report("2026-08-22T09:00:20.000Z"));
            // «Свой» профиль — последним по ФС; папка сессии есть, транскриптов пока нет
            var ownRoot = Path.Combine(_profilesRoot, "z-own");
            var flat = string.Concat(cwd.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-'));
            var ownDir = Path.Combine(ownRoot, "projects", flat, _sessionId, "subagents");
            Directory.CreateDirectory(ownDir);

            var watcher = new SubagentStreamWatcher(cwd, _sessionId, _ => Task.CompletedTask,
                events: _events, profilesRoot: _profilesRoot, preferredConfigRoot: ownRoot);
            watcher.PollInterval = TestPoll;
            watcher.Start();

            // Агент текущего прогона пишет в свой профиль
            File.WriteAllLines(Path.Combine(ownDir, "agent-own.jsonl"),
            [
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                Report("2026-08-22T10:00:20.000Z"),
            ]);
            File.WriteAllText(Path.Combine(ownDir, "agent-own.meta.json"),
                "{\"toolUseId\":\"toolu_own\",\"agentType\":\"mark\",\"description\":\"Свой агент\"}");

            // Finalize дренирует сам — без ожидания тика поллинга
            await watcher.FinalizeAsync(["toolu_own"], "tool_result");
            watcher.Dispose();

            _passports.Select(p => p.AgentId).Should().Equal("own");
        }
        finally { TranscriptRoots.ProfilesRoot = null; }
    }

    [Fact]
    public async Task PreferredConfigRoot_ПапкиВНёмНет_ПереборПрофилейКакРаньше()
    {
        TranscriptRoots.ProfilesRoot = _profilesRoot;
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
            // Подсказка указывает на профиль без папки сессии — это подсказка, а не запрет:
            // общий перебор обязан найти агента там, где он есть
            var emptyProfile = Path.Combine(_profilesRoot, "empty-profile");
            Directory.CreateDirectory(Path.Combine(emptyProfile, "projects"));

            var watcher = new SubagentStreamWatcher(cwd, _sessionId, _ => Task.CompletedTask,
                events: _events, profilesRoot: _profilesRoot, preferredConfigRoot: emptyProfile);
            watcher.PollInterval = TestPoll;
            watcher.Start();

            var (_, agentFile) = SetupProfileSubagent("sub-test", _sessionId, "agent-swept", cwd,
                Prompt("2026-08-22T10:00:00.000Z", "Задача"),
                Report("2026-08-22T10:00:20.000Z"));

            await watcher.FinalizeAsync([ToolUseIdOf(agentFile)], "tool_result");
            watcher.Dispose();

            _passports.Select(p => p.AgentId).Should().Equal("agent-swept");
        }
        finally { TranscriptRoots.ProfilesRoot = null; }
    }

    [Fact]
    public void Matches_ДругойПрофильПрогона_ВатчерНеПереиспользуется()
    {
        var cwd = Path.Combine(Path.GetTempPath(), "Ccs W test " + Guid.NewGuid().ToString("N"));
        var root = Path.Combine(_profilesRoot, "glm");
        using var watcher = new SubagentStreamWatcher(cwd, _sessionId, _ => Task.CompletedTask,
            profilesRoot: _profilesRoot, preferredConfigRoot: root);

        watcher.Matches(cwd, _sessionId, root).Should().BeTrue();
        // Фолбэк сменил провайдера → новый процесс под другим CLAUDE_CONFIG_DIR: папка
        // транскриптов другая, закешированный _dir старого ватчера её не увидит
        watcher.Matches(cwd, _sessionId, Path.Combine(_profilesRoot, "sub-claude-2")).Should().BeFalse();
        watcher.Matches(cwd, _sessionId, null).Should().BeFalse();
    }

    [Fact]
    public async Task МножествоАгентов_ПрофильИДопКорень_НаходятсяВсе()
    {
        TranscriptRoots.ProfilesRoot = _profilesRoot;

        // Регистрируем дополнительный корень
        var extraRoot = Path.Combine(Path.GetTempPath(), "claude-extra-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(extraRoot);
        TranscriptRoots.AddAllowedRoot(extraRoot);

        try
        {
            // У каждой сессии свой ватчер со своим cwd — как в продукте. Один ватчер
            // следит ровно за одной папкой (_dir кэшируется), поэтому корни проверяем
            // двумя независимыми ватчерами. Id сессий РАЗНЫЕ: в продукте сессия живёт
            // ровно в одном проекте, а фолбэк-поиск папки идёт по id сессии без учёта
            // cwd — с общим id второй ватчер нашёл бы папку первого
            var extraPassports = new List<SubagentRunPassport>();
            // Вторая шина только для второго ватчера: паспорта с cwd2 попадают в extraPassports,
            // основной _events хранит паспорта с cwd1.
            var extraEvents = new TurnEventBus();
            extraEvents.OnNotification<SubagentRunCompleted>(e =>
            {
                lock (extraPassports) extraPassports.Add(e.Passport);
                return Task.CompletedTask;
            });
            var seen1 = 0;
            var seen2 = 0;
            var sessionId2 = "sess-" + Guid.NewGuid().ToString("N");

            var cwd1 = Path.Combine(Path.GetTempPath(), "Ccs W test1 " + Guid.NewGuid().ToString("N"));
            using var watcher1 = new SubagentStreamWatcher(cwd1, _sessionId,
                _ => { seen1++; return Task.CompletedTask; },
                events: _events, profilesRoot: _profilesRoot);

            var cwd2 = Path.Combine(Path.GetTempPath(), "Ccs W test2 " + Guid.NewGuid().ToString("N"));
            using var watcher2 = new SubagentStreamWatcher(cwd2, sessionId2,
                _ => { seen2++; return Task.CompletedTask; },
                events: extraEvents, profilesRoot: _profilesRoot);

            watcher1.PollInterval = watcher2.PollInterval = TestPoll;
            watcher1.Start();
            watcher2.Start();

            // Агент под ProfilesRoot (профиль подписки, не зарегистрирован в AllowedRoots)
            SetupProfileSubagent("sub-test", _sessionId, "agent-profile", cwd1,
                Prompt("2026-08-22T10:00:00.000Z", "Задача 1"),
                Report("2026-08-22T10:00:20.000Z"));

            // Агент под дополнительным корнем (зарегистрированный профиль провайдера)
            var flat2 = string.Concat(cwd2.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-'));
            var sessionDir = Path.Combine(extraRoot, flat2, sessionId2, "subagents");
            Directory.CreateDirectory(sessionDir);
            File.WriteAllLines(Path.Combine(sessionDir, "agent-extra.jsonl"), new[]
            {
                Prompt("2026-08-22T10:01:00.000Z", "Задача 2"),
                Report("2026-08-22T10:01:20.000Z")
            });
            File.WriteAllText(Path.Combine(sessionDir, "agent-extra.meta.json"),
                "{\"toolUseId\":\"toolu_extra\",\"agentType\":\"designer\",\"description\":\"Доп. агент\"}");

            // Ждём, пока оба ватчера реально прочитают своих агентов (текст реплики
            // эмитится в ленту) — потом Dispose эмитит паспорта
            await Task.WhenAll(ScansAsync(watcher1), ScansAsync(watcher2));
            watcher1.Dispose();
            watcher2.Dispose();

            _passports.Select(p => p.AgentId).Should().Contain("agent-profile");
            // agent-extra.jsonl → id «extra» (префикс agent- отрезается при разборе имени)
            extraPassports.Select(p => p.AgentId).Should().Contain("extra");
        }
        finally
        {
            TranscriptRoots.ProfilesRoot = null;
            if (Directory.Exists(extraRoot))
                Directory.Delete(extraRoot, recursive: true);
        }
    }

    // Тесты сокращают интервалы — продуктовые значения при этом не меняются
    [Fact]
    public void Дефолты_ИнтервалыПродуктаНеТронуты()
    {
        using var watcher = new SubagentStreamWatcher("/tmp/x", _sessionId, _ => Task.CompletedTask);
        watcher.PollInterval.Should().Be(TimeSpan.FromMilliseconds(1500));
        watcher.BgDoneRecheckDelay.Should().Be(TimeSpan.FromSeconds(10));
    }
}
