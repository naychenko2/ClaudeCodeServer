using System.Threading;
using System.Threading.Tasks;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

public class TranscriptMigratorTests : IDisposable
{
    private readonly string _tempDir;
    private readonly string _src;
    private readonly string _dst;

    public TranscriptMigratorTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "migrator_tests_" + Guid.NewGuid().ToString("N"));
        _src = Path.Combine(_tempDir, "src-profile");
        _dst = Path.Combine(_tempDir, "dst-profile");
        Directory.CreateDirectory(_src);
        Directory.CreateDirectory(_dst);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private const string Cwd = @"C:\Projects\my-app";
    // Рабочая папка после включения отдельного дерева чата (TryRelocateCwd)
    private const string NewCwd = @"C:\Homes\admin\.worktrees\my-app\wt-feature";
    private const string SessionId = "abc-123";

    private string SeedTranscript(string root, string? flat = null, string content = "{\"type\":\"user\"}")
    {
        var dir = Path.Combine(root, "projects", flat ?? TranscriptMigrator.FlattenCwd(Cwd));
        Directory.CreateDirectory(dir);
        var file = Path.Combine(dir, SessionId + ".jsonl");
        File.WriteAllText(file, content);
        return file;
    }

    [Fact]
    public void FlattenCwd_ЗаменяетНеАлфавитноЦифровыеНаДефис()
    {
        TranscriptMigrator.FlattenCwd(@"C:\Projects\my-app").Should().Be("C--Projects-my-app");
    }

    [Fact]
    public void FindTranscript_ПоСоглашениюОбУплощении()
    {
        var seeded = SeedTranscript(_src);
        TranscriptMigrator.FindTranscript(_src, Cwd, SessionId).Should().Be(seeded);
    }

    [Fact]
    public void FindTranscript_ФолбэкСканПоЧужойПапке()
    {
        // Раскладка не по соглашению (другая версия CLI) — транскрипт всё равно находится
        var seeded = SeedTranscript(_src, flat: "some-legacy-layout");
        TranscriptMigrator.FindTranscript(_src, Cwd, SessionId).Should().Be(seeded);
    }

    [Fact]
    public void FindTranscript_НетПапкиProjects_Null()
    {
        TranscriptMigrator.FindTranscript(_src, Cwd, SessionId).Should().BeNull();
    }

    [Fact]
    public void TryMigrate_КопируетТранскриптВЦелевойПрофиль()
    {
        SeedTranscript(_src, content: "line1\nline2");

        var ok = TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out var error);

        ok.Should().BeTrue(error);
        var dstFile = Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl");
        File.Exists(dstFile).Should().BeTrue();
        File.ReadAllText(dstFile).Should().Be("line1\nline2");
    }

    [Fact]
    public async Task TryMigrate_ИсточникЗанятКли_КопируетСРетраем()
    {
        // Инцидент 2026-08-10: умирающий процесс CLI держит активный .jsonl и не делится чтением
        // — эксклюзивный File.Copy падал «file is being used by another process». Эмуляция: holder
        // с FileShare.Write (делится записью, но НЕ чтением — как CLI), отпускаем через ~60мс.
        // CopyFileShared ретраит с паузой и успевает после отпускания.
        var srcFile = SeedTranscript(_src, content: "line1\nline2\n");
        var holdTaken = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var hold = Task.Run(() =>
        {
            using var fs = new FileStream(srcFile, FileMode.Open, FileAccess.Write, FileShare.Write);
            holdTaken.TrySetResult();
            Thread.Sleep(60);
        });
        await holdTaken.Task; // holder взял файл — теперь источник занят

        var ok = TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out var error);

        await hold; // holder отпущен
        ok.Should().BeTrue(error);
        var dstFile = Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl");
        File.Exists(dstFile).Should().BeTrue();
        File.ReadAllText(dstFile).Should().Be("line1\nline2\n");
    }

    [Fact]
    public void TryMigrate_ПереноситПапкуСабагентов()
    {
        var srcFile = SeedTranscript(_src);
        var subagents = Path.Combine(Path.GetDirectoryName(srcFile)!, SessionId, "subagents");
        Directory.CreateDirectory(subagents);
        File.WriteAllText(Path.Combine(subagents, "agent-1.jsonl"), "{}");

        TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out _).Should().BeTrue();

        File.Exists(Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd),
            SessionId, "subagents", "agent-1.jsonl")).Should().BeTrue();
    }

    [Fact]
    public void TryMigrate_БезТранскрипта_FalseСПричиной()
    {
        var ok = TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out var error);

        ok.Should().BeFalse();
        error.Should().Contain(SessionId);
    }

    [Fact]
    public void TryMigrate_ПовторнаяМиграция_ПерезаписываетЦель()
    {
        // Туда-обратно (фейловер, потом возврат): копия не должна падать на существующем файле
        SeedTranscript(_src, content: "v2");
        SeedTranscript(_dst, content: "v1");

        var ok = TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out var error);

        ok.Should().BeTrue(error);
        File.ReadAllText(Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl"))
            .Should().Be("v2");
    }

    [Fact]
    public void TryMigrate_ФолбэкРаскладка_СохраняетИмяПапкиИсточника()
    {
        // Найдено фолбэк-сканом → копируем под тем же именем папки: у CLI этой версии
        // своё соглашение об уплощении, пересчитанное имя он мог бы не найти
        SeedTranscript(_src, flat: "legacy-layout");

        TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out _).Should().BeTrue();

        File.Exists(Path.Combine(_dst, "projects", "legacy-layout", SessionId + ".jsonl")).Should().BeTrue();
    }

    // --- Переезд между рабочими папками одного профиля (worktree чата) ---

    [Fact]
    public void TryRelocateCwd_КопируетВПапкуНовогоCwd()
    {
        // Целевая папка считается от НОВОГО cwd (в отличие от TryMigrate, где она
        // намеренно берётся у источника): --resume ищет транскрипт по уплощённому cwd
        SeedTranscript(_src, content: "line1\nline2");

        var ok = TranscriptMigrator.TryRelocateCwd(_src, Cwd, NewCwd, SessionId, out var error);

        ok.Should().BeTrue(error);
        var dstFile = Path.Combine(_src, "projects", TranscriptMigrator.FlattenCwd(NewCwd), SessionId + ".jsonl");
        File.Exists(dstFile).Should().BeTrue();
        File.ReadAllText(dstFile).Should().Be("line1\nline2");
    }

    [Fact]
    public void TryRelocateCwd_ИсходникОстаётся()
    {
        // Обратный переезд (выключение worktree) дешевле, если копия старого cwd на месте
        var seeded = SeedTranscript(_src);

        TranscriptMigrator.TryRelocateCwd(_src, Cwd, NewCwd, SessionId, out _).Should().BeTrue();

        File.Exists(seeded).Should().BeTrue();
    }

    [Fact]
    public void TryRelocateCwd_ПереноситПапкуСабагентов()
    {
        var srcFile = SeedTranscript(_src);
        var subagents = Path.Combine(Path.GetDirectoryName(srcFile)!, SessionId, "subagents");
        Directory.CreateDirectory(subagents);
        File.WriteAllText(Path.Combine(subagents, "agent-1.jsonl"), "{}");

        TranscriptMigrator.TryRelocateCwd(_src, Cwd, NewCwd, SessionId, out _).Should().BeTrue();

        File.Exists(Path.Combine(_src, "projects", TranscriptMigrator.FlattenCwd(NewCwd),
            SessionId, "subagents", "agent-1.jsonl")).Should().BeTrue();
    }

    [Fact]
    public void TryRelocateCwd_ТранскриптНеНайден_ОшибкаБезИзменений()
    {
        // Вызывающий (SetWorktreeAsync) по false откатывает уже созданное дерево —
        // значит папку нового cwd мы после неудачи оставлять не должны
        var ok = TranscriptMigrator.TryRelocateCwd(_src, Cwd, NewCwd, SessionId, out var error);

        ok.Should().BeFalse();
        error.Should().Contain(SessionId);
        Directory.Exists(Path.Combine(_src, "projects", TranscriptMigrator.FlattenCwd(NewCwd)))
            .Should().BeFalse();
    }

    [Fact]
    public void TryRelocateCwd_КонтейнерныйCwd_УплощаетсяПоСлешам()
    {
        // У container-пользователя CLI видит контейнерный путь (/projects/…), поэтому
        // и переезд считается по нему же — уплощение одинаково для обоих разделителей
        const string containerCwd = "/projects/foo";
        const string containerWt = "/projects/foo/.worktrees/wt-bar";
        SeedTranscript(_src, flat: TranscriptMigrator.FlattenCwd(containerCwd));

        var ok = TranscriptMigrator.TryRelocateCwd(_src, containerCwd, containerWt, SessionId, out var error);

        ok.Should().BeTrue(error);
        TranscriptMigrator.FlattenCwd(containerCwd).Should().Be("-projects-foo");
        File.Exists(Path.Combine(_src, "projects", TranscriptMigrator.FlattenCwd(containerWt),
            SessionId + ".jsonl")).Should().BeTrue();
    }

    // --- Уборка транскрипта при удалении чата ---

    [Fact]
    public void FindAllTranscripts_НеДублируетНайденноеПоСоглашению()
    {
        // Файл лежит там, где его ждет соглашение, и попадает же под фолбэк-скан —
        // в результате он должен быть один раз, иначе счетчик удаленных врал бы
        var seeded = SeedTranscript(_src);

        TranscriptMigrator.FindAllTranscripts([_src], Cwd, SessionId)
            .Should().BeEquivalentTo([seeded]);
    }

    [Fact]
    public void DeleteEverywhere_УдаляетТранскриптПоСоглашению()
    {
        var seeded = SeedTranscript(_src);

        TranscriptMigrator.DeleteEverywhere([_src], Cwd, SessionId).Should().Be(1);

        File.Exists(seeded).Should().BeFalse();
    }

    [Fact]
    public void DeleteEverywhere_УдаляетКопииВоВсехКорнях()
    {
        // Копии остаются после смены провайдера (TryMigrate исходник не удаляет) —
        // уборка обязана пройти по всем профилям, а не только по текущему
        var inSrc = SeedTranscript(_src);
        var inDst = SeedTranscript(_dst);

        TranscriptMigrator.DeleteEverywhere([_src, _dst], Cwd, SessionId).Should().Be(2);

        File.Exists(inSrc).Should().BeFalse();
        File.Exists(inDst).Should().BeFalse();
    }

    [Fact]
    public void DeleteEverywhere_БезCwd_НаходитСканом()
    {
        // Рабочую папку сессии определить не удалось (проект удален) — остается скан
        var seeded = SeedTranscript(_src);

        TranscriptMigrator.DeleteEverywhere([_src], cwd: null, SessionId).Should().Be(1);

        File.Exists(seeded).Should().BeFalse();
    }

    [Fact]
    public void DeleteEverywhere_УноситПапкуСабагентов()
    {
        var seeded = SeedTranscript(_src);
        var sessionDir = Path.Combine(Path.GetDirectoryName(seeded)!, SessionId);
        Directory.CreateDirectory(Path.Combine(sessionDir, "subagents"));
        File.WriteAllText(Path.Combine(sessionDir, "subagents", "agent-1.jsonl"), "{}");

        TranscriptMigrator.DeleteEverywhere([_src], Cwd, SessionId).Should().Be(1);

        Directory.Exists(sessionDir).Should().BeFalse();
    }

    [Fact]
    public void DeleteEverywhere_ЧужиеТранскриптыВТойЖеПапкеНеТрогает()
    {
        // Ключевой инвариант: один ~/.claude делят несколько инстансов сервера и
        // интерактивные сессии пользователя. Бьем строго по {csid}.jsonl, а папку —
        // никогда, иначе уборка снесла бы чужую историю
        var mine = SeedTranscript(_src);
        var dir = Path.GetDirectoryName(mine)!;
        var foreign = Path.Combine(dir, "e4d1f0aa-0000-4000-8000-000000000001.jsonl");
        File.WriteAllText(foreign, "{\"type\":\"user\"}");

        TranscriptMigrator.DeleteEverywhere([_src], Cwd, SessionId).Should().Be(1);

        File.Exists(mine).Should().BeFalse();
        File.Exists(foreign).Should().BeTrue();
        Directory.Exists(dir).Should().BeTrue();
    }

    [Fact]
    public void DeleteEverywhere_БезТранскрипта_НольБезИсключения()
    {
        TranscriptMigrator.DeleteEverywhere([_src, _dst], Cwd, SessionId).Should().Be(0);
    }

    [Fact]
    public void DeleteEverywhere_НесуществующийКорень_НольБезИсключения()
    {
        // Профиль провайдера создается лениво: корня может не быть вовсе
        var missing = Path.Combine(_tempDir, "no-such-profile");

        TranscriptMigrator.DeleteEverywhere([missing], Cwd, SessionId).Should().Be(0);
    }

    [Fact]
    public void DeleteEverywhere_ПовторКорня_НеЗавышаетСчетчик()
    {
        // Корни в списке способны повторяться (профиль подписки и ~/.claude указывают на
        // одну папку). File.Delete на уже удаленном файле молчит, и счетчик врал бы в логе
        SeedTranscript(_src);

        TranscriptMigrator.DeleteEverywhere([_src, _src], Cwd, SessionId).Should().Be(1);
    }

    [Theory]
    [InlineData(@"..\..\evil")]
    [InlineData("../../evil")]
    [InlineData(@"sub\dir\id")]
    [InlineData("")]
    [InlineData("   ")]
    public void DeleteEverywhere_КлючНеИмяФайла_НичегоНеДелает(string badId)
    {
        // sessions.json правится и руками — путь в ключе увел бы удаление за пределы профиля
        var victim = Path.Combine(_tempDir, "evil.jsonl");
        File.WriteAllText(victim, "не трогать");

        TranscriptMigrator.DeleteEverywhere([_src], Cwd, badId).Should().Be(0);
        TranscriptMigrator.FindAllTranscripts([_src], Cwd, badId).Should().BeEmpty();

        File.Exists(victim).Should().BeTrue();
    }

    // --- Нормализация провайдеро-специфичных блоков MCP (инцидент 21.11: GLM → Kimi) ---
    // Фикстура GLM webReader: assistant-строка с mcp_tool_use (+ thinking и text рядом —
    // они обязаны пережить нормализацию) и user-строка с mcp_tool_result.

    private const string McpUseLine =
        "{\"parentUuid\":\"u1\",\"type\":\"assistant\",\"message\":{\"id\":\"msg-glm\",\"role\":\"assistant\"," +
        "\"model\":\"glm-5.3-flash\",\"content\":[" +
        "{\"type\":\"thinking\",\"thinking\":\"смотрю страницу\",\"signature\":null}," +
        "{\"type\":\"mcp_tool_use\",\"id\":\"call_abc\",\"name\":\"webReader\",\"server_name\":\"web_reader\"," +
        "\"input\":{\"url\":\"https://example.com\"}}," +
        "{\"type\":\"text\",\"text\":\"Открываю страницу\"}]},\"timestamp\":\"2026-11-21T18:00:00.000Z\"}";

    private const string McpResultLine =
        "{\"parentUuid\":\"u2\",\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[" +
        "{\"type\":\"mcp_tool_result\",\"tool_use_id\":\"call_abc\",\"content\":[{\"type\":\"text\",\"text\":\"страница\"}]}" +
        "]},\"timestamp\":\"2026-11-21T18:01:00.000Z\"}";

    private const string PlainCyrillicLine = "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"Продолжай\"}}";

    private static string JoinLines(params string[] lines) => string.Join("\n", lines) + "\n";

    private static System.Text.Json.Nodes.JsonArray? ContentOf(string line) =>
        System.Text.Json.Nodes.JsonNode.Parse(line)?["message"]?["content"] as System.Text.Json.Nodes.JsonArray;

    // Инцидент 2026-12-04: DeepSeek (OpenCode Go) записал thinking из одного пробела, и после
    // переноса на подписку Claude каждый ход и компакция падали 400 «each thinking block must
    // contain non-whitespace thinking». Блок остаётся (строка не должна опустеть), текст — заглушка.
    private const string BlankThinkingLine =
        "{\"parentUuid\":\"u1\",\"type\":\"assistant\",\"message\":{\"id\":\"msg-ds\",\"role\":\"assistant\"," +
        "\"model\":\"deepseek-v4.1-flash\",\"content\":[{\"type\":\"thinking\",\"thinking\":\" \",\"signature\":\"\"}]}}";

    [Fact]
    public void TryMigrate_ПустойThinking_ПолучаетЗаглушку_ПрочиеНеТрогаются()
    {
        SeedTranscript(_src, content: JoinLines(BlankThinkingLine, McpUseLine, PlainCyrillicLine));

        TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out var error, normalizeMcpBlocks: true)
            .Should().BeTrue(error);

        var dstFile = Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl");
        var lines = File.ReadAllLines(dstFile);
        var blank = ContentOf(lines[0]);
        blank.Should().NotBeNull();
        blank!.Count.Should().Be(1);
        blank[0]!["type"]!.GetValue<string>().Should().Be("thinking");
        blank[0]!["thinking"]!.GetValue<string>().Should().Be(TranscriptMigrator.BlankThinkingPlaceholder);
        ContentOf(lines[1])![0]!["thinking"]!.GetValue<string>().Should().Be("смотрю страницу");
        lines[2].Should().Be(PlainCyrillicLine);
    }

    [Fact]
    public void TryMigrate_НормализуетMcpПаруВЦелевойКопии()
    {
        SeedTranscript(_src, content: JoinLines(McpUseLine, McpResultLine, PlainCyrillicLine));

        var ok = TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out var error,
            normalizeMcpBlocks: true);

        ok.Should().BeTrue(error);
        var dstFile = Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl");
        // Исходник не тронут — нормализуется только целевая копия
        File.ReadAllText(Path.Combine(_src, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl"))
            .Should().Contain("mcp_tool_use").And.Contain("server_name");
        // use-блок: type → tool_use, server_name удалён, id/name/input сохранены,
        // соседние thinking/text не тронуты (в фикстуре tool_use — второй блок, после thinking)
        var use = ContentOf(File.ReadLines(dstFile).First());
        use.Should().NotBeNull();
        use![0]!["type"]!.GetValue<string>().Should().Be("thinking");
        use![1]!["type"]!.GetValue<string>().Should().Be("tool_use");
        use[1]!["id"]!.GetValue<string>().Should().Be("call_abc");
        use[1]!["name"]!.GetValue<string>().Should().Be("webReader");
        use[1]!["input"]!["url"]!.GetValue<string>().Should().Be("https://example.com");
        (use[1] as System.Text.Json.Nodes.JsonObject)!.Should().NotContainKey("server_name");
        use[2]!["type"]!.GetValue<string>().Should().Be("text");
    }

    [Fact]
    public void TryMigrate_БезНормализации_КопияПобайтовая()
    {
        var body = JoinLines(McpUseLine, McpResultLine);
        SeedTranscript(_src, content: body);

        // normalizeMcpBlocks не передаётся (default false) — ротация подписок пула и
        // копии внутри одного провайдера обязаны остаться побайтовыми (критерий c1)
        var ok = TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out var error);

        ok.Should().BeTrue(error);
        File.ReadAllText(Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl"))
            .Should().Be(body, "без нормализации копия побайтовая — mcp-блоки не тронуты");
    }

    [Fact]
    public void TryMigrate_Нормализация_СтрокиБезMcpОстаютсяИсходными()
    {
        // С normalize=true файл перезаписывается только если нашлись блоки; строки без
        // подстроки сохраняются байт-в-байт
        var body = JoinLines(PlainCyrillicLine, "{\"type\":\"summary\",\"summary\":\"итог\"}");
        SeedTranscript(_src, content: body);

        TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out _, normalizeMcpBlocks: true)
            .Should().BeTrue();

        File.ReadAllText(Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl"))
            .Should().Be(body);
    }

    [Fact]
    public void TryMigrate_Нормализация_БитаяJsonСтрокаНеВалитФайл()
    {
        // Строка с подстрокой, но не JSON-объект с message.content — остаётся как есть,
        // нормализация не имеет права ломать resume
        var body = JoinLines("not json {\"mcp_tool_use\"", McpUseLine);
        SeedTranscript(_src, content: body);

        TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out var error, normalizeMcpBlocks: true)
            .Should().BeTrue(error);

        var dstLines = File.ReadAllLines(Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl"));
        dstLines[0].Should().Be("not json {\"mcp_tool_use\"");
        ContentOf(dstLines[1])![1]!["type"]!.GetValue<string>().Should().Be("tool_use");
    }

    [Fact]
    public void TryMigrate_Нормализация_ResultСServerName_ИмяСрезается()
    {
        var resultWithServer = "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[" +
            "{\"type\":\"mcp_tool_result\",\"tool_use_id\":\"call_x\",\"server_name\":\"web_reader\"," +
            "\"content\":\"ок\"}]}}";
        SeedTranscript(_src, content: JoinLines(resultWithServer));

        TranscriptMigrator.TryMigrate(_src, _dst, Cwd, SessionId, out var error, normalizeMcpBlocks: true)
            .Should().BeTrue(error);

        var dstFile = Path.Combine(_dst, "projects", TranscriptMigrator.FlattenCwd(Cwd), SessionId + ".jsonl");
        var block = ContentOf(File.ReadLines(dstFile).First())![0];
        block!["type"]!.GetValue<string>().Should().Be("tool_result");
        (block as System.Text.Json.Nodes.JsonObject)!.Should().NotContainKey("server_name");
        block["tool_use_id"]!.GetValue<string>().Should().Be("call_x");
        block["content"]!.GetValue<string>().Should().Be("ок");
    }
}
