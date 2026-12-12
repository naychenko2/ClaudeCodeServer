using System.Diagnostics;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

public class ChatHistoryServiceTests : IDisposable
{
    private readonly string _tempDir;
    private readonly ChatHistoryService _sut;

    public ChatHistoryServiceTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "chat_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _sut = new ChatHistoryService(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json")
            }).Build());
    }

    [Fact]
    public async Task LoadAsync_NonExistentSession_ReturnsEmpty()
    {
        var result = await _sut.LoadAsync("nonexistent-session");
        result.Should().BeEmpty();
    }

    [Fact]
    public async Task Interrupted_СериализуетсяТудаОбратно()
    {
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId, [new StoredUserMessage("вопрос"), new StoredInterruptedMessage(1_700_000_000_000)]);

        File.ReadAllText(Directory.GetFiles(_tempDir, "history.json", SearchOption.AllDirectories).Single())
            .Should().Contain("\"kind\":\"interrupted\"");
        var loaded = await _sut.LoadAsync(sessionId);
        loaded[1].Should().BeOfType<StoredInterruptedMessage>()
            .Which.Timestamp.Should().Be(1_700_000_000_000);
    }

    // Карточка обрезки контекста рядом с обычной репликой — и это не «ещё один тип за компанию».
    // Вид карточки ("prune"/"compact_cloud") просится полем `kind`, но это имя занято
    // дискриминатором полиморфизма StoredMessage. Резолвер System.Text.Json строится ОДИН раз
    // на весь базовый тип, поэтому конфликт имён убивает запись и чтение history.json у ВСЕХ
    // чатов, а не только у записи прунинга: StoredTextMessage в этом же наборе — проверка
    // ровно на это. На диске поле называется `pruneKind` — как и у элемента ленты на фронте.
    [Fact]
    public async Task ContextPruned_СериализуетсяТудаОбратно_НеЛомаяОстальнуюИсторию()
    {
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId, [
            new StoredTextMessage("обычная реплика"),
            new StoredContextPrunedMessage("prune", 234_000, 46_000, 66, 64, 1, 1, 87.5, 18_000, 20_000)]);

        var json = File.ReadAllText(
            Directory.GetFiles(_tempDir, "history.json", SearchOption.AllDirectories).Single());
        json.Should().Contain("\"kind\":\"context_pruned\"", "дискриминатор остаётся за kind");
        json.Should().Contain("\"pruneKind\":\"prune\"", "вид карточки едет отдельным именем");

        var loaded = await _sut.LoadAsync(sessionId);
        loaded[0].Should().BeOfType<StoredTextMessage>();
        var card = loaded[1].Should().BeOfType<StoredContextPrunedMessage>().Subject;
        card.Kind.Should().Be("prune");
        card.TokensBefore.Should().Be(234_000);
        card.TokensAfter.Should().Be(46_000);
        card.Blocks.Should().Be(66);
        card.ResultBlocks.Should().Be(64);
        card.InputBlocks.Should().Be(1);
        card.ThinkingBlocks.Should().Be(1);
        card.PrefillSeconds.Should().Be(87.5);
        card.CacheReadTokens.Should().Be(18_000);
        card.PromptTokens.Should().Be(20_000);
    }

    // Строковый контракт PromptCacheMissReason (шаг B-1r): JSON одного поля идентичен в обоих
    // каналах — history.json пишется _opts (конвертер добавлен ровно ради этого совпадения),
    // SignalR/MVC — с JsonStringEnumConverter(CamelCase) из Program.cs. Конвертер и имена
    // членов (JsonStringEnumMemberName, camelCase) заданы на самом enum — гарантия формата
    // сериализаторам без глобального конвертера.
    // До фикса история отдавала число, а хаб — строку: фронте пришлось бы разбирать два
    // формата одного поля.
    [Fact]
    public async Task PromptCacheMissReason_одинаковый_строковый_JSON_в_обох_каналах()
    {
        var state = new PromptCacheState(1000, 500, 1_700_000_000_000, "1h", 8000, PromptCacheMissReason.SystemChanged);

        // SignalR/MVC-канал: те же опции, что в Program.cs (AddJsonOptions / AddJsonProtocol)
        var hubOpts = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
        hubOpts.Converters.Add(new System.Text.Json.Serialization.JsonStringEnumConverter(JsonNamingPolicy.CamelCase));
        var expected = JsonSerializer.Serialize(state, hubOpts);
        expected.Should().Contain("\"missReason\":\"systemChanged\"", "enum сериализуется строкой, а не числом");

        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId, [new StoredResultMessage("success", 100, 1, null, null) { PromptCache = state }]);

        var raw = File.ReadAllText(Path.Combine(_tempDir, "sessions", sessionId, "history.json"));
        raw.Should().Contain(expected, "поле в истории пишется ровно тем же JSON, что и на SignalR");

        // Обратное чтение: строка парсится обратно в enum
        (await _sut.LoadAsync(sessionId)).Should().ContainSingle()
            .Which.Should().BeOfType<StoredResultMessage>()
            .Which.PromptCache!.MissReason.Should().Be(PromptCacheMissReason.SystemChanged);
    }

    // Legacy-история хранила причину числом (порядок членов до явной фиксации): «3» — это
    // Unavailable, а не следующий по текущему порядку член. Числа зафиксированы в enum явно.
    [Theory]
    [InlineData("0", PromptCacheMissReason.None)]
    [InlineData("1", PromptCacheMissReason.SystemChanged)]
    [InlineData("2", PromptCacheMissReason.MessagesChanged)]
    [InlineData("3", PromptCacheMissReason.Unavailable)]
    [InlineData("4", PromptCacheMissReason.PreviousMessageNotFound)]
    [InlineData("5", PromptCacheMissReason.ModelChanged)]
    [InlineData("6", PromptCacheMissReason.ToolsChanged)]
    public void PromptCacheMissReason_legacy_число_читается_по_зафиксированному_номеру(string legacy, PromptCacheMissReason expected)
    {
        var json = $$"""{"readTokens":1,"writtenTokens":2,"anchorAtMs":null,"ttl":null,"missedTokens":null,"missReason":{{legacy}}}""";
        var opts = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
        opts.Converters.Add(new System.Text.Json.Serialization.JsonStringEnumConverter(JsonNamingPolicy.CamelCase));

        JsonSerializer.Deserialize<PromptCacheState>(json, opts)!.MissReason.Should().Be(expected);
    }

    // Каждое имя на проводе — ровно свой член enum, и наоборот: тег метрики ccs.prompt_cache.turns
    // и значение поля на проводе — один и тот же camelCase (TurnTelemetry.CacheMissReasonTag).
    // Разъезд имён — молча потерянный разрез в SigNoz.
    [Theory]
    [InlineData("none", PromptCacheMissReason.None)]
    [InlineData("systemChanged", PromptCacheMissReason.SystemChanged)]
    [InlineData("messagesChanged", PromptCacheMissReason.MessagesChanged)]
    [InlineData("unavailable", PromptCacheMissReason.Unavailable)]
    [InlineData("previousMessageNotFound", PromptCacheMissReason.PreviousMessageNotFound)]
    [InlineData("modelChanged", PromptCacheMissReason.ModelChanged)]
    [InlineData("toolsChanged", PromptCacheMissReason.ToolsChanged)]
    public void PromptCacheMissReason_имя_на_проводе_это_член_enum(string wire, PromptCacheMissReason expected)
    {
        var json = $$"""{"readTokens":1,"writtenTokens":2,"anchorAtMs":null,"ttl":null,"missedTokens":null,"missReason":"{{wire}}"}""";
        var opts = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
        opts.Converters.Add(new System.Text.Json.Serialization.JsonStringEnumConverter(JsonNamingPolicy.CamelCase));

        JsonSerializer.Deserialize<PromptCacheState>(json, opts)!.MissReason.Should().Be(expected);
    }

    [Fact]
    public async Task AppendTurnAborted_ХодОстановленПользователем_НеСчитаетсяОборванным()
    {
        // Отметка «Стоп» закрывает ход — плашка «сервер перезапущен» поверх неё была бы ложью
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId, [new StoredUserMessage("вопрос"), new StoredInterruptedMessage(1)]);

        await _sut.AppendTurnAbortedAsync(sessionId);

        (await _sut.LoadAsync(sessionId)).OfType<StoredErrorMessage>().Should().BeEmpty();
    }

    [Fact]
    public async Task SaveAsync_ThenLoadAsync_ReturnsSameMessages()
    {
        var sessionId = Guid.NewGuid().ToString();
        var messages = new List<StoredMessage>
        {
            new StoredUserMessage("hello", null),
            new StoredTextMessage("world")
        };

        await _sut.SaveAsync(sessionId, messages);
        var loaded = await _sut.LoadAsync(sessionId);

        loaded.Should().HaveCount(2);
        loaded[0].Should().BeOfType<StoredUserMessage>()
            .Which.Text.Should().Be("hello");
        loaded[1].Should().BeOfType<StoredTextMessage>()
            .Which.Text.Should().Be("world");
    }

    // Легаси-карточка «Бюджет итерации израсходован» (вид BudgetExhausted снят из выдачи
    // фичей «Снять бюджетные лимиты», 12.12.2026; в enum остался пометой [Obsolete] —
    // только для чтения старых записей). Открытая карточка закрывается как снятая ПРИ
    // ЗАГРУЗКЕ — оба пути истории видят её погашенной (критерий c3): LoadAsync (им читает
    // и гидратирует аккумулятор живой чат) и LoadSync (синхронные читатели ядра,
    // GetOpenTeamEscalationsSync). Погашенная и чужая карточка (Stopped) не меняются.
    [Fact]
    public async Task LegacyBudgetExhausted_ОткрытаяКарточкаСнимаетсяПриЗагрузке_ОбаПути()
    {
        var sessionId = Guid.NewGuid().ToString();
#pragma warning disable CS0618 // легаси-вид в фикстуре — это и есть предмет теста
        var openCard = new TeamEscalation { Kind = TeamEscalationKind.BudgetExhausted, Title = "Бюджет исчерпан" };
        var resolvedCard = new TeamEscalation
        {
            Kind = TeamEscalationKind.BudgetExhausted, Title = "Бюджет исчерпан",
            Resolved = true, ChosenActionId = "finish",
        };
#pragma warning restore CS0618
        var stoppedCard = new TeamEscalation
        {
            Kind = TeamEscalationKind.Stopped, Title = "Практика остановлена", Resolved = false,
        };
        await _sut.SaveAsync(sessionId, [
            new StoredTeamEscalationMessage { EscalationId = "open-budget", Escalation = openCard },
            new StoredTeamEscalationMessage { EscalationId = "resolved-budget", Escalation = resolvedCard },
            new StoredTeamEscalationMessage { EscalationId = "stopped", Escalation = stoppedCard },
        ]);

        // Путь 1: LoadAsync — холодное чтение с диска
        var viaAsync = (await _sut.LoadAsync(sessionId)).OfType<StoredTeamEscalationMessage>()
            .ToDictionary(m => m.EscalationId);
        viaAsync["open-budget"].Escalation.Resolved.Should().BeTrue(
            "открытая карточка бюджета снята при загрузке — проекция стадии её не ждёт");
        viaAsync["open-budget"].Escalation.ResolutionNote.Should().Contain("бюджет");
        viaAsync["resolved-budget"].Escalation.ChosenActionId.Should().Be("finish",
            "чужое решение не перезаписано");
        viaAsync["stopped"].Escalation.Resolved.Should().BeFalse("Stopped не трогаем");

        // Путь 2: LoadSync — тот же разбор и та же нормализация
        var viaSync = _sut.LoadSync(sessionId).OfType<StoredTeamEscalationMessage>()
            .ToDictionary(m => m.EscalationId);
        viaSync["open-budget"].Escalation.Resolved.Should().BeTrue("оба пути истории согласованы");
        viaSync["stopped"].Escalation.Resolved.Should().BeFalse();

        // Чтение второй раз — идемпотентно, без исключений
        var again = (await _sut.LoadAsync(sessionId)).OfType<StoredTeamEscalationMessage>()
            .ToDictionary(m => m.EscalationId);
        again["open-budget"].Escalation.Resolved.Should().BeTrue();
        again.Count.Should().Be(3, "фикстура цел — записи не потеряны");
    }

    // Вид enum BudgetExhausted помечен [Obsolete] и ЧИТАЕТСЯ: старая история и старое
    // wire-значение «budgetExhausted» десериализуются (критерий c3).
    [Fact]
    public void LegacyBudgetExhausted_ВидObsolete_ИЧитаетсяИзСтроки()
    {
        var field = typeof(TeamEscalationKind).GetMember(nameof(TeamEscalationKind.BudgetExhausted)).Single();
        field.GetCustomAttributes(typeof(ObsoleteAttribute), inherit: false)
            .Should().ContainSingle("вид помечен как устаревший — выдача снята, чтение сохранено");

        var opts = new JsonSerializerOptions
        {
            Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() },
        };
        JsonSerializer.Deserialize<TeamEscalationKind>("\"budgetExhausted\"", opts)
            .Should().Be(TeamEscalationKind.BudgetExhausted, "старые записи десериализуются обратно");
    }

    [Fact]
    public async Task SaveAsync_CreatesDirectoriesAutomatically()
    {
        var sessionId = "new-session-" + Guid.NewGuid();
        var messages = new List<StoredMessage> { new StoredTextMessage("test") };

        await _sut.SaveAsync(sessionId, messages);

        var path = Path.Combine(_tempDir, "sessions", sessionId, "history.json");
        File.Exists(path).Should().BeTrue();
    }

    [Fact]
    public async Task LoadAsync_CorruptedFile_ReturnsEmpty()
    {
        var sessionId = "corrupt-session";
        var dir = Path.Combine(_tempDir, "sessions", sessionId);
        Directory.CreateDirectory(dir);
        await File.WriteAllTextAsync(Path.Combine(dir, "history.json"), "NOT_VALID_JSON{{{{");

        var result = await _sut.LoadAsync(sessionId);
        result.Should().BeEmpty();
    }

    // История старого чата с записями выпиленных механик (meeting_phase/pipeline_phase)
    // не должна пропадать: легаси-записи с неизвестным kind тихо пропускаются,
    // валидные сообщения вокруг них читаются как обычно
    [Fact]
    public async Task LoadAsync_LegacyMeetingAndPipelineEntries_SkippedButValidKept()
    {
        var sessionId = "legacy-session";
        var dir = Path.Combine(_tempDir, "sessions", sessionId);
        Directory.CreateDirectory(dir);
        await File.WriteAllTextAsync(Path.Combine(dir, "history.json"), """
        [
          { "kind": "user_message", "text": "привет" },
          { "kind": "meeting_phase", "meetingId": "m1", "phase": "independent", "question": "q",
            "entries": [ { "personaId": "p1", "text": "позиция", "isError": false } ] },
          { "kind": "text", "text": "ответ" },
          { "kind": "pipeline_phase", "pipelineId": "pl1", "phase": "plan", "task": "t",
            "personaId": "p2", "text": "план", "round": 1 },
          { "kind": "result", "subtype": "success", "durationMs": 100, "numTurns": 1 }
        ]
        """);

        var loaded = await _sut.LoadAsync(sessionId);

        loaded.Should().HaveCount(3, "легаси-записи пропущены, валидные остались");
        loaded[0].Should().BeOfType<StoredUserMessage>().Which.Text.Should().Be("привет");
        loaded[1].Should().BeOfType<StoredTextMessage>().Which.Text.Should().Be("ответ");
        loaded[2].Should().BeOfType<StoredResultMessage>().Which.Subtype.Should().Be("success");
    }

    [Fact]
    public async Task SaveAsync_OverwritesExisting()
    {
        var sessionId = Guid.NewGuid().ToString();
        var first = new List<StoredMessage> { new StoredTextMessage("first") };
        var second = new List<StoredMessage> { new StoredTextMessage("second") };

        await _sut.SaveAsync(sessionId, first);
        await _sut.SaveAsync(sessionId, second);

        var loaded = await _sut.LoadAsync(sessionId);
        loaded.Should().HaveCount(1);
        loaded[0].Should().BeOfType<StoredTextMessage>().Which.Text.Should().Be("second");
    }

    [Fact]
    public async Task SaveAndLoad_AllStoredMessageTypes_RoundTripsCorrectly()
    {
        var sessionId = Guid.NewGuid().ToString();
        var tool = new StoredToolUseMessage { Id = "t1", Name = "bash", Input = new { command = "ls" } };
        tool.Result = "file1.txt";
        tool.IsError = false;

        var messages = new List<StoredMessage>
        {
            new StoredUserMessage("prompt", ["file.txt"]),
            new StoredSessionStartedMessage("claude-3", "auto"),
            new StoredThinkingMessage("thinking..."),
            new StoredTextMessage("response"),
            tool,
            new StoredFileChangedMessage("src/file.cs", 5, 2),
            new StoredResultMessage("success", 1500, 1),
            new StoredErrorMessage("oops")
        };

        await _sut.SaveAsync(sessionId, messages);
        var loaded = await _sut.LoadAsync(sessionId);

        loaded.Should().HaveCount(8);
        loaded[0].Should().BeOfType<StoredUserMessage>().Which.AttachedPaths.Should().Contain("file.txt");
        loaded[1].Should().BeOfType<StoredSessionStartedMessage>().Which.Model.Should().Be("claude-3");
        loaded[2].Should().BeOfType<StoredThinkingMessage>().Which.Text.Should().Be("thinking...");
        loaded[3].Should().BeOfType<StoredTextMessage>();
        loaded[4].Should().BeOfType<StoredToolUseMessage>().Which.Result.Should().Be("file1.txt");
        loaded[5].Should().BeOfType<StoredFileChangedMessage>().Which.Added.Should().Be(5);
        loaded[6].Should().BeOfType<StoredResultMessage>().Which.DurationMs.Should().Be(1500);
        loaded[7].Should().BeOfType<StoredErrorMessage>().Which.Text.Should().Be("oops");
    }

    // Записи session_started до добавления поля TurnWorktree не несли его вовсе — System.Text.Json
    // обязан подставить default (null), а не бросить, иначе вся история старого чата пропадала бы
    [Fact]
    public async Task LoadAsync_SessionStartedБезTurnWorktreeВJson_ЧитаетсяСNull()
    {
        var sessionId = Guid.NewGuid().ToString();
        var dir = Path.Combine(_tempDir, "sessions", sessionId);
        Directory.CreateDirectory(dir);
        await File.WriteAllTextAsync(Path.Combine(dir, "history.json"),
            """[{"kind":"session_started","model":"claude-3","mode":"auto"}]""");

        var loaded = await _sut.LoadAsync(sessionId);

        loaded.Should().ContainSingle()
            .Which.Should().BeOfType<StoredSessionStartedMessage>()
            .Which.TurnWorktree.Should().BeNull();
    }

    // --- Последний_known_размер_контекста (фолбэк оценки для ContextCapacityRegistry) ---
    // Обратный проход до последнего result с ContextTokens>0. Серверный аналог фронтового
    // lastContextOf: живое значение usage теряется при обрыве хода/рестарте, а StoredResultMessage
    // переживает и то, и другое — поэтому реестр ёмкости опирается на историю как на фолбэк.

    [Fact]
    public async Task LastContextFromHistory_НесуществующийЧат_ReturnsNull()
    {
        _sut.LastContextFromHistory("no-such-session").Should().BeNull();
    }

    [Fact]
    public void LastContextFromHistory_ПустойId_ReturnsNull()
    {
        _sut.LastContextFromHistory("").Should().BeNull("пустой id — грузить нечего");
        _sut.LastContextFromHistory("   ").Should().BeNull();
    }

    [Fact]
    public async Task LastContextFromHistory_НетResultВИстории_ReturnsNull()
    {
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId, [new StoredUserMessage("hi"), new StoredTextMessage("ответ")]);

        _sut.LastContextFromHistory(sessionId).Should().BeNull("result с токенами отсутствует");
    }

    [Fact]
    public async Task LastContextFromHistory_ПоследнийResultСКонтекстом_ReturnsЕго()
    {
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId,
        [
            new StoredUserMessage("hi"),
            new StoredResultMessage("success", 100, 1, contextTokens: 50_000),
        ]);

        _sut.LastContextFromHistory(sessionId).Should().Be(50_000);
    }

    // Несколько ходов — берём ПОСЛЕДНИЙ (контекст растёт: самый свежий result — лучшая оценка
    // текущего размера). Это ключевое свойство для фолбэка оценки при ContextOverflow.
    [Fact]
    public async Task LastContextFromHistory_НесколькоРезультатов_БерётПоследний()
    {
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId,
        [
            new StoredResultMessage("success", 100, 1, contextTokens: 30_000),
            new StoredResultMessage("success", 200, 2, contextTokens: 80_000),
        ]);

        _sut.LastContextFromHistory(sessionId).Should().Be(80_000, "самый свежий result");
    }

    // Последний result с нулём/null (ход без usage, старая история до поля) — пропускается,
    // берём предыдущий ненулевой. 0 — это «оценки нет» (guard RecordOverflow), и возвращать его
    // как фолбэк бессмысленно: реестр всё равно не записался бы.
    [Fact]
    public async Task LastContextFromHistory_ПоследнийResultСНулём_БерётПредыдущийНенулевой()
    {
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId,
        [
            new StoredResultMessage("success", 100, 1, contextTokens: 60_000),
            new StoredUserMessage("ещё"),
            // Последний result: ContextTokens отсутствует (null) — как старая история до поля
            new StoredResultMessage("success", 200, 2),
        ]);

        _sut.LastContextFromHistory(sessionId).Should().Be(60_000,
            "null/0 у последнего result пропущен — берём предыдущий ненулевой");
    }

    // Совместимость со старой историей: result без TranscriptTailUuid читается как null,
    // поле опциональное (фича chat-branch, шаг 5). Хранилище — System.Text.Json, отсутствующее
    // свойство тихо подставляет default для ссылочного типа, но проверим явно: легаси-чат
    // с диска остаётся рабочим без миграции.
    [Fact]
    public async Task LoadAsync_СтараяИсторияБезTranscriptTailUuid_ПолеNull()
    {
        var sessionId = Guid.NewGuid().ToString();
        var dir = Path.Combine(_tempDir, "sessions", sessionId);
        Directory.CreateDirectory(dir);
        await File.WriteAllTextAsync(Path.Combine(dir, "history.json"), """
        [
          { "kind": "user_message", "text": "привет" },
          { "kind": "result", "subtype": "success", "durationMs": 100, "numTurns": 1 }
        ]
        """);

        var loaded = await _sut.LoadAsync(sessionId);

        loaded.OfType<StoredResultMessage>().Single()
            .TranscriptTailUuid.Should().BeNull();
    }

    // --- Поиск по чатам: optional sink (CS-3) ---

    // Recording-sink: пишет ключи; hook OnSaved даёт исключение по заказу теста.
    private sealed class RecordingSink : ClaudeHomeServer.Services.ChatSearch.IChatSearchChangeSink
    {
        internal readonly List<string> Saved = [];
        internal Action<string>? OnSaved;

        public void OnHistorySaved(string historyKey)
        {
            OnSaved?.Invoke(historyKey);
            Saved.Add(historyKey);
        }

        public void OnSessionDeleted(string sessionId) { }
    }

    private ChatHistoryService ServiceWithSink(ClaudeHomeServer.Services.ChatSearch.IChatSearchChangeSink? sink) =>
        new(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json")
            }).Build(), sink);

    [Fact]
    public async Task SaveAsync_УведомляетПоискПослеУспешнойЗаписи_ОднимКлючом()
    {
        var sink = new RecordingSink();
        var sut = ServiceWithSink(sink);
        var sessionId = Guid.NewGuid().ToString();

        await sut.SaveAsync(sessionId, [new StoredUserMessage("реплика")]);

        // Ключ уведомления — тот же, что у файла истории (claudeSessionId).
        sink.Saved.Should().Equal(sessionId);
        File.Exists(Path.Combine(_tempDir, "sessions", sessionId, "history.json")).Should().BeTrue();
    }

    [Fact]
    public async Task SaveAsync_ПровалЗаписи_НеУведомляетПоиск()
    {
        var sink = new RecordingSink();
        var sut = ServiceWithSink(sink);
        var sessionId = Guid.NewGuid().ToString();
        // На месте каталога сессии — обычный файл: Directory.CreateDirectory в Save
        // падает, и это честный провал записи (платформы дают IO/Access).
        var sessionsRoot = Path.Combine(_tempDir, "sessions");
        Directory.CreateDirectory(sessionsRoot);
        File.WriteAllText(Path.Combine(sessionsRoot, sessionId), "не каталог");

        var act = async () => await sut.SaveAsync(sessionId, [new StoredUserMessage("реплика")]);

        await act.Should().ThrowAsync<Exception>();
        sink.Saved.Should().BeEmpty("уведомление — только после успешной записи (И2)");
    }

    [Fact]
    public async Task ИсключениеПоисковогоSink_НеМеняетРезультатЗаписиИсторий()
    {
        var sink = new RecordingSink { OnSaved = _ => throw new InvalidOperationException("индексер упал") };
        var sut = ServiceWithSink(sink);
        var sessionId = Guid.NewGuid().ToString();

        // I3: отказ поиска не роняет запись чата — ни исключения наружу, ни потери файла.
        await sut.Invoking(s => s.SaveAsync(sessionId, [new StoredUserMessage("реплика")]))
            .Should().NotThrowAsync();

        var loaded = await sut.LoadAsync(sessionId);
        loaded.Should().ContainSingle().Which.Should().BeOfType<StoredUserMessage>();
    }

    // Хвост W3: отказ хука инвалидации производных кэшей не должен глотать уведомление
    // поиска. Порядок: хук раньше (снимает производные кэши до уведомления), его
    // исключение откладывается и идёт наружу ПОСЛЕ уведомления; поиск получает ключ ровно
    // один раз. Мутация «вернуть хук после блока уведомления» краснит её: исключение
    // ушло бы до OnHistorySaved — поиск остался бы без уведомления.
    [Fact]
    public async Task ИсключениеХукаИнвалидации_ПоискУведомлёнОднимКлючом_ОшибкаИдётНаружу()
    {
        var sink = new RecordingSink();
        var sut = ServiceWithSink(sink);
        var sessionId = Guid.NewGuid().ToString();
        // Подписчик-фейк вместо реального хука сегментного кэша: он безопасен, проверка —
        // на отказе хука как таковом
        sut.OnKeyInvalidated(_ => throw new InvalidOperationException("инвалидация кэша упала"));

        var act = async () => await sut.SaveAsync(sessionId, [new StoredUserMessage("реплика")]);

        await act.Should().ThrowAsync<InvalidOperationException>("отказ инвалидации виден вызывающему");
        // Уведомление поиска не теряется при отказе инвалидации — ровно один ключ
        sink.Saved.Should().Equal([sessionId]);
        File.Exists(Path.Combine(_tempDir, "sessions", sessionId, "history.json")).Should().BeTrue();
    }

    [Fact]
    public async Task БезSink_ЗаписьИдётРовноКакПрежде()
    {
        // Тот же путь без наблюдателя: подсистема выключена — запись не меняется.
        var sessionId = Guid.NewGuid().ToString();
        await ServiceWithSink(null).SaveAsync(sessionId, [new StoredUserMessage("реплика")]);

        File.Exists(Path.Combine(_tempDir, "sessions", sessionId, "history.json")).Should().BeTrue();
    }

    // --- Async-чтение и awaitable-цепочка (волна 2, H3) ---

    // Фейк с задержанным async-чтением: LoadAsync не отдаёт результат, пока его явно
    // не выпустят (или сама не выпустит через секунду — защита от зависшего теста).
    // Фейк — единственный путь измерить «не блокирует» детерминированно: настоящий
    // файловый ввод-вывод на tmpfs слишком быстр для замера, а «не вернул результат
    // сразу» было бы верно и для синхронной реализации.
    private sealed class DelayedLoadHistory : ChatHistoryService
    {
        private readonly TaskCompletionSource<bool> _release =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly string _tempDir;
        private Timer? _selfRelease;

        internal DelayedLoadHistory(string tempDir)
            : base(new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(tempDir, "projects.json"),
                    ["History:ReadCacheBudgetMiB"] = "0",
                }).Build())
        {
            _tempDir = tempDir;
        }

        public override async Task<List<StoredMessage>> LoadAsync(string claudeSessionId)
        {
            if (_selfRelease is null)
            {
                // Само-выпуск через секунду: ошибочная (блокирующая) реализация
                // доживёт до красного утверждения, а не зависнет до конца прогона.
                _selfRelease = new Timer(
                    static (object? s) => ((TaskCompletionSource<bool>)s!).TrySetResult(true),
                    _release, 1000, Timeout.Infinite);
            }
            await _release.Task;
            return await base.LoadAsync(claudeSessionId);
        }

        internal void Release() => _release.TrySetResult(true);

        internal string PathOf(string csid) => System.IO.Path.Combine(_tempDir, "sessions", csid, "history.json");
    }

    [Fact]
    public async Task LoadAsync_UsesAsyncIoAndAwaitableLastContext()
    {
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId, [new StoredResultMessage("success", 100, 1, contextTokens: 42_000)]);
        var fake = new DelayedLoadHistory(_tempDir);

        // Вызов вернулся ДО конца чтения — цепочка awaitable, поток вызывающего свободен.
        // Блокирующая реализация (GetAwaiter().GetResult()) простояла бы здесь до
        // само-выпуска фейка (~1 с) и дала бы красное время возврата.
        var started = Stopwatch.StartNew();
        var pending = fake.LastContextFromHistoryAsync(sessionId);
        var returnedMs = started.Elapsed.TotalMilliseconds;
        started.Stop();
        pending.IsCompleted.Should().BeFalse("чтение ещё идёт — вызов не мог вернуть готовый результат");
        returnedMs.Should().BeLessThan(500,
            "LastContextFromHistoryAsync не блокирует вызывающий: он вернул незавершённый Task");

        fake.Release();
        (await pending).Should().Be(42_000, "после окончания чтения цепочка отдаёт результат как обычно");
    }

    // Синхронный контракт Llm (оценка контекста Func<int) живёт, но не через sync-over-async:
    // с H3 LoadAsync настоящий async, и LastContextFromHistory читает диск напрямую.
    [Fact]
    public async Task LastContextFromHistory_СинхронныйЧитательНеЖдётЗадержанногоLoadAsync()
    {
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId, [new StoredResultMessage("success", 100, 1, contextTokens: 70_000)]);
        var fake = new DelayedLoadHistory(_tempDir);

        var started = Stopwatch.StartNew();
        var value = fake.LastContextFromHistory(sessionId);
        started.Stop();

        value.Should().Be(70_000);
        started.Elapsed.TotalMilliseconds.Should().BeLessThan(500,
            "синхронный читатель не зашёл в задержанный LoadAsync — он читает файл сам (LoadSync)");
    }

    // Настоящий async-ввод-вывод (H3): большое чтение не выполняется на вызывающем
    // потоке — вызов возвращает НЕЗАВЕРШЁННУЮ задачу. У синхронной реализации
    // (Task.FromResult) она была бы готова в момент вызова — тест красный.
    [Fact]
    public async Task LoadAsync_БольшойФайлНеЧитаетсяНаВызывающемПотоке()
    {
        var sessionId = "big-" + Guid.NewGuid().ToString("N");
        var dir = Path.Combine(_tempDir, "sessions", sessionId);
        Directory.CreateDirectory(dir);
        var text = new string('x', 12 * 1024 * 1024);
        await File.WriteAllTextAsync(Path.Combine(dir, "history.json"),
            $$"""[{"kind":"user_message","text":"{{text}}"}]""");

        var pending = _sut.LoadAsync(sessionId);
        pending.IsCompleted.Should().BeFalse(
            "12 МБ читаются не на вызывающем потоке: синхронное чтение дало бы готовый результат сразу");

        var messages = await pending;
        messages.Should().ContainSingle().Which.Should().BeOfType<StoredUserMessage>()
            .Which.Text.Should().HaveLength(12 * 1024 * 1024);
    }

    // Async-путь не меняет семантику повреждённого файла (прежний путь — JsonFileStore):
    // синтаксически битый history.json не перезатирается, а уносится в .corrupt-снимок,
    // а состояние поднимается из прежнего валидного .corrupt-бэкапа.
    [Fact]
    public async Task LoadAsync_БитыйФайл_OtnosNaCorruptIBakkepyNeTretaetsya()
    {
        var sessionId = Guid.NewGuid().ToString();
        var dir = Path.Combine(_tempDir, "sessions", sessionId);
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, "history.json");

        // Прежний валидный снимок (в проде его оставил бы провал чтения целого файла) —
        // из него и положено подниматься состоянию.
        await File.WriteAllTextAsync(Path.Combine(dir, "history.json.corrupt-20260101-000000.bak"),
            """[{"kind":"text","text":"целое"}]""");
        await File.WriteAllTextAsync(path, "NOT_VALID_JSON{{{{");

        var loaded = await _sut.LoadAsync(sessionId);
        loaded.Should().ContainSingle().Which.Should().BeOfType<StoredTextMessage>()
            .Which.Text.Should().Be("целое", "состояние поднято из валидного .corrupt-бэкапа");

        // Битый текущий файл не перезатёр: он унесён рядом новым .corrupt-снимком
        File.Exists(path).Should().BeFalse("повреждённый файл уходит в .corrupt, а не остаётся на месте");
        Directory.GetFiles(dir, "history.json.corrupt-*.bak").Length.Should().Be(2,
            "прежний снимок цел, рядом лёг новый — ничего не перезатёрто");
    }

    // ── B1 (волна 3 «Быстродействие чатов»): история пишется relaxed-UTF-8 ──────────────
    // Замер W3-0a: 68 МиБ файла при ~24 МиБ содержимого — дефолтный энкодер уносит каждый
    // не-ASCII в \uXXXX (6 байт на кириллическую букву вместо 2). После правки кириллица
    // идёт литералом; чтение и формат полей не меняются.

    private string HistoryPath(string sessionId) => Path.Combine(_tempDir, "sessions", sessionId, "history.json");

    // «Прежние» опции чтения/записи: ровно то, чем история писалась до B1 (без Encoder).
    private static readonly JsonSerializerOptions LegacyOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    [Fact]
    public async Task SaveAsync_КириллицаПишетсяЛитераломUTF8_ЧтениеВозвращаетТотЖеТекст()
    {
        var sessionId = Guid.NewGuid().ToString();
        const string text = "Полная проверка кириллицы: ёёюящщщ «кавычки» — как на проде.";
        await _sut.SaveAsync(sessionId, [new StoredUserMessage(text)]);

        var raw = File.ReadAllText(HistoryPath(sessionId));
        raw.Should().Contain("Полная проверка кириллицы", "кириллица в файле — литералы UTF-8");
        raw.Should().NotContain("\\u04", "ни одной escape-последовательности для кириллицы");

        var loaded = await _sut.LoadAsync(sessionId);
        loaded.Should().ContainSingle().Which.Should().BeOfType<StoredUserMessage>()
            .Which.Text.Should().Be(text);
    }

    [Fact]
    public async Task SaveAsync_ОбязательныеЭкраныНаМесте_JSONВален_EnumПрежний()
    {
        var sessionId = Guid.NewGuid().ToString();
        // Кавычка, backslash, табуляция обязательны любому энкодеру; литеральная
        // последовательность П (backslash + u) обязана остаться собой, а не стать escape;
        // </script> теперь пишется литералом — файла, встраиваемого в HTML, нет нигде.
        const string tricky = "</script> \"кавычка\" backslash:\\ литерала \\u041f таб:\t конец";
        var state = new PromptCacheState(1, 2, null, null, null, PromptCacheMissReason.SystemChanged);
        await _sut.SaveAsync(sessionId, [
            new StoredUserMessage(tricky),
            new StoredResultMessage("success", 100, 1, null, null) { PromptCache = state }]);

        var raw = File.ReadAllText(HistoryPath(sessionId));
        raw.Should().Contain("\\\"кавычка\\\"", "кавычки остаются экранированы");
        raw.Should().Contain("\\\\u041f", "backslash перед u — двойной escape, последовательность цела");
        raw.Should().Contain("\\t", "табуляция остаётся экранирована");
        raw.Should().Contain("</script>", "HTML-символы relaxed-энкодер не экранирует — контекста HTML у файла нет");
        raw.Should().Contain("\"missReason\":\"systemChanged\"", "enum по-прежнему строкой");

        using (JsonDocument.Parse(raw)) { /* файл синтаксически валиден */ }

        var loaded = await _sut.LoadAsync(sessionId);
        loaded[0].Should().BeOfType<StoredUserMessage>().Which.Text.Should().Be(tricky);
        loaded[1].Should().BeOfType<StoredResultMessage>().Which.PromptCache!.MissReason
            .Should().Be(PromptCacheMissReason.SystemChanged);
    }

    [Fact]
    public async Task СтарыйEscapedФайлЧитается_ЯкорныйОтпечатокНеМеняется()
    {
        var sessionId = Guid.NewGuid().ToString();
        Directory.CreateDirectory(Path.Combine(_tempDir, "sessions", sessionId));
        var messages = new List<StoredMessage>
        {
            new StoredUserMessage("кириллический вопрос «прошлого» формата"),
            new StoredResultMessage("ok", 10, 1, null, null),
        };
        // Запись «прежним» кодом: те же опции, но без Encoder — файл действительно escaped.
        await File.WriteAllTextAsync(HistoryPath(sessionId), JsonSerializer.Serialize(messages, LegacyOpts));
        File.ReadAllText(HistoryPath(sessionId)).Should().Contain("\\u04", "файл записан старым encoder");

        var loaded = await _sut.LoadAsync(sessionId);
        loaded.Should().HaveCount(2);
        loaded[0].Should().BeOfType<StoredUserMessage>().Which.Text
            .Should().Be("кириллический вопрос «прошлого» формата");

        var anchor = ChatHistoryTail.AnchorIndex(loaded);
        anchor.Should().Be(1);
        ChatHistoryTail.PrefixFingerprint(loaded, anchor).Should()
            .Be(ChatHistoryTail.PrefixFingerprint(messages, anchor),
                "отпечаток считается JSON'ом записей (FpOptions без Encoder) — экранирование файла на него не влияет");
    }

    [Fact]
    public async Task ПрежнийEncoderЧитаетЛитералы_ИПриЗаписиВозвращаетEscapes()
    {
        var sessionId = Guid.NewGuid().ToString();
        await _sut.SaveAsync(sessionId, [new StoredUserMessage("кириллица литералом")]);
        File.ReadAllText(HistoryPath(sessionId)).Should().NotContain("\\u04");

        // Обратная совместимость: код со старыми опциями читает новый файл без изменений...
        var raw = JsonSerializer.Deserialize<List<JsonElement>>(File.ReadAllText(HistoryPath(sessionId)), LegacyOpts)!;
        // ...а при своей записи возвращает escapes — старый читатель не теряет и свой формат.
        JsonSerializer.Serialize(raw, LegacyOpts).Should().Contain("\\u04");
    }

    // Конкурентность не поехала: запись идёт прежним JsonFileStore.Save (tmp+fsync+rename,
    // лок на путь). Два конкурентных SaveAsync одного файла — файл остаётся валидным JSON
    // полной последней записи, служебных .tmp не остаётся.
    [Fact]
    public async Task ConcurrentSaveAsync_ОдногоФайла_ВалидныйJSON_БезПотерьИМусора()
    {
        var sessionId = Guid.NewGuid().ToString();
        var dir = Path.Combine(_tempDir, "sessions", sessionId);
        var messages = new List<StoredMessage>
        {
            new StoredUserMessage("конкурентная кириллица"),
            new StoredResultMessage("ok", 1, 1, null, null),
        };

        await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => Task.Run(() => _sut.SaveAsync(sessionId, messages))));

        using (var doc = JsonDocument.Parse(File.ReadAllText(HistoryPath(sessionId))))
            doc.RootElement.GetArrayLength().Should().Be(2, "победившая запись полна: обе записи на месте");
        Directory.GetFiles(dir, "*.tmp").Should().BeEmpty("временные файлы за собой не оставляются");

        (await _sut.LoadAsync(sessionId)).Should().HaveCount(2);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir))
            Directory.Delete(_tempDir, recursive: true);
    }
}
