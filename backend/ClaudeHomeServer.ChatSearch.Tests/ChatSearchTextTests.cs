using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.ChatSearch;

namespace ClaudeHomeServer.Tests.Services;

// Экстрактор индексируемых записей и построитель FTS-запроса (CS-2).
// Состав индекса — таблица «Что индексируем» разреза (Арх-1 §2); грамматика q — I6.
public class ChatSearchTextTests
{
    // ---------- включение: что реально едет в индекс ----------

    [Fact]
    public void Extract_РепликаЧеловека_ИндексируетсяСРольюHuman()
    {
        var result = ChatSearchText.Extract([new StoredUserMessage("почини индекс", timestamp: 111)]);

        result.Should().ContainSingle().Which.Should().BeEquivalentTo(new
        {
            Ordinal = 0,
            Role = ChatSearchRole.Human,
            Timestamp = (long?)111,
            Body = "почини индекс",
            Attachments = (string?)null,
        });
    }

    [Fact]
    public void Extract_РепликаАгентаИзДругогоЧата_ИндексируетсяСРольюAgent()
    {
        // chats_send: сообщение прислано агентом — оно видно в ленте и остаётся searchable
        var result = ChatSearchText.Extract([new StoredUserMessage("доклад исполнителя", viaAgent: true)]);

        result.Should().ContainSingle().Which.Role.Should().Be(ChatSearchRole.Agent);
    }

    [Fact]
    public void Extract_АвтоматическаяРеплика_ИндексируетсяСРольюAuto()
    {
        var result = ChatSearchText.Extract([new StoredUserMessage("промпт задачи", auto: true)]);

        result.Should().ContainSingle().Which.Role.Should().Be(ChatSearchRole.Auto);
    }

    [Fact]
    public void Extract_ТекстОсновногоАгента_Индексируется()
    {
        var result = ChatSearchText.Extract([new StoredTextMessage("ответ ассистента", timestamp: 222)]);

        result.Should().ContainSingle().Which.Should().BeEquivalentTo(new
        {
            Ordinal = 0,
            Role = ChatSearchRole.Assistant,
            Timestamp = (long?)222,
            Body = "ответ ассистента",
        });
    }

    [Fact]
    public void Extract_Ошибка_ИндексируетсяСвоейРолью()
    {
        var result = ChatSearchText.Extract([new StoredErrorMessage("сбой хода") { Timestamp = 333 }]);

        result.Should().ContainSingle().Which.Role.Should().Be(ChatSearchRole.Error);
    }

    [Fact]
    public void Extract_ПутиВложений_ЕдутСлабойКолонкойБезСодержимогоФайлов()
    {
        var result = ChatSearchText.Extract([new StoredUserMessage("посмотри файл", attachedPaths: ["docs/a.md", "docs/b.md"])]);

        result.Should().ContainSingle().Which.Attachments.Should().Be("docs/a.md\ndocs/b.md");
    }

    // Хвост R-CS-2: сообщение без текста, но с вложениями — искомое по путям
    // (таблица «Что индексируем»: AttachedPaths — слабая колонка). Раньше оно терялось
    // на гейте пустого тела и не попадало в индекс вовсе.
    [Fact]
    public void Extract_СообщениеБезТекстаСВложениями_ИндексируетсяПоПутям()
    {
        var result = ChatSearchText.Extract([
            new StoredUserMessage("", attachedPaths: ["docs/приложен.md"]),
            new StoredUserMessage("   ", attachedPaths: ["docs/второй.md", "docs/третий.md"]),
        ]);

        result.Should().HaveCount(2);
        result[0].Body.Should().BeEmpty();
        result[0].Attachments.Should().Be("docs/приложен.md");
        result[1].Attachments.Should().Be("docs/второй.md\ndocs/третий.md");
    }

    [Fact]
    public void Extract_НиТекстаНиВложений_СтрокиНет()
    {
        var result = ChatSearchText.Extract([
            new StoredUserMessage(""),
            new StoredUserMessage("  ", attachedPaths: []),
            new StoredUserMessage("  ", attachedPaths: ["  "]), // пустой путь — не путь
        ]);

        result.Should().BeEmpty();
    }

    // ---------- исключение: что остаётся вне поиска ----------

    [Fact]
    public void Extract_СлужебнаяДиректива_Исключается()
    {
        var result = ChatSearchText.Extract([new StoredUserMessage("continuation directive", systemDirective: true)]);

        result.Should().BeEmpty();
    }

    [Fact]
    public void Extract_ПлашкаШтаба_Исключается()
    {
        var result = ChatSearchText.Extract([new StoredUserMessage("сводка волны", staffNote: "Итог волны")]);

        result.Should().BeEmpty();
    }

    [Fact]
    public void Extract_ТекстСабагента_Исключается()
    {
        // ParentToolUseId — текст живёт внутри карточки tool_use, не в основной ленте
        var result = ChatSearchText.Extract([
            new StoredTextMessage("рассуждение сабагента", parentToolUseId: "toolu_1"),
            new StoredThinkingMessage("сабагентный thinking", parentToolUseId: "toolu_1"),
        ]);

        result.Should().BeEmpty();
    }

    [Fact]
    public void Extract_ThinkingИToolUseИПрочиеКарточки_Исключаются()
    {
        var tool = new StoredToolUseMessage { Id = "toolu_1", Name = "Bash", Input = "ls", Result = "out" };
        var result = ChatSearchText.Extract([
            new StoredThinkingMessage("внутренние рассуждения"),
            tool,
            new StoredResultMessage("success", 100, 1),
            new StoredFileChangedMessage("a.cs", 1, 0),
            new StoredSessionStartedMessage("m", "mode"),
            new StoredModuleRecord { Module = "x", RecordType = "y", Fallback = "текст карточки" },
        ]);

        result.Should().BeEmpty();
    }

    // Новый вид записей попадает в поиск только после явного расширения экстрактора:
    // default-ветка не индексирует его случайно.
    private sealed class StoredUnknownKindMessage : StoredMessage
    {
        public string Text { get; init; } = "текст неизвестной карточки";
    }

    [Fact]
    public void Extract_НеизвестныйKindПропускаетсяПоэлементно_СоседниеЗаписиЖивут()
    {
        var result = ChatSearchText.Extract([
            new StoredUserMessage("видимая реплика"),
            new StoredUnknownKindMessage(),
            new StoredTextMessage("видимый ответ"),
        ]);

        result.Should().HaveCount(2);
    }

    [Fact]
    public void Extract_НеизвестныйKindВJSON_НеДоходитДоЭкстрактора_КакПриЧтенииЛенты()
    {
        // Тот же поэлементный разбор, что у ChatHistoryService.ReadTolerant: элемент с
        // неизвестным discriminator пропускается, остальные читаются.
        var json = """[{"kind":"user_message","Text":"видимая реплика"},{"kind":"future_card","data":{"x":1}}]""";
        var messages = new List<StoredMessage>();
        var reader = new Utf8JsonReader(Encoding.UTF8.GetBytes(json), isFinalBlock: true, state: default);
        if (reader.Read() && reader.TokenType == JsonTokenType.StartArray)
        {
            while (reader.Read() && reader.TokenType != JsonTokenType.EndArray)
            {
                using var doc = JsonDocument.ParseValue(ref reader);
                try
                {
                    if (doc.RootElement.Deserialize<StoredMessage>() is { } message) messages.Add(message);
                }
                catch (JsonException) { /* неизвестный kind — поэлементный пропуск */ }
            }
        }

        var result = ChatSearchText.Extract(messages);
        result.Should().ContainSingle().Which.Body.Should().Be("видимая реплика");
    }

    [Fact]
    public void Extract_ПустаяРеплика_НеДаётСтрокиИндекса()
    {
        var result = ChatSearchText.Extract([
            new StoredUserMessage("   "),
            new StoredTextMessage(""),
            new StoredErrorMessage(""),
        ]);

        result.Should().BeEmpty();
    }

    [Fact]
    public void Extract_OrdinalПропускаемыхЗаписей_СохраняютНумерациюИстории()
    {
        // Ключ (session_id, ordinal) и порядок при timestamp=null не зависят от того,
        // какие записи оказались в индексе: ordinal — позиция в исходном списке.
        var result = ChatSearchText.Extract([
            new StoredThinkingMessage("вне индекса"),          // 0
            new StoredUserMessage("реплика"),                   // 1
            new StoredTextMessage("сабагент", parentToolUseId: "t"), // 2
            new StoredTextMessage("ответ"),                     // 3
        ]);

        result.Select(e => e.Ordinal).Should().Equal(1, 3);
    }

    // ---------- SHA-256 содержимого ----------

    [Fact]
    public void ContentHash_ОдинаковоеСодержимое_ДаетОдинаковыйХеш()
    {
        var a = ChatSearchText.ContentHash(new StoredTextMessage("тот же текст", timestamp: 100));
        var b = ChatSearchText.ContentHash(new StoredTextMessage("тот же текст", timestamp: 100));

        a.Should().Be(b).And.HaveLength(64);
    }

    [Fact]
    public void ContentHash_ПравкаТекстаИлиПолей_ДаетДругойХеш()
    {
        var before = ChatSearchText.ContentHash(new StoredTextMessage("текст до правки", timestamp: 100));
        var after = ChatSearchText.ContentHash(new StoredTextMessage("текст после правки", timestamp: 100));
        var otherField = ChatSearchText.ContentHash(new StoredTextMessage("текст до правки", timestamp: 101));

        after.Should().NotBe(before);
        otherField.Should().NotBe(before);
    }

    // ---------- построитель FTS-запроса (I6) ----------

    [Theory]
    // префикс только последнего токена ≥3
    [InlineData("поиск", "\"поиск\"*")]
    [InlineData("поисковая система", "\"поисковая\" \"система\"*")]
    [InlineData("Система", "\"Система\"*")] // регистр сохраняем: case folding делает unicode61
    [InlineData("café résumé", "\"café\" \"résumé\"*")]
    // короткие хвосты — точные, без префикса
    [InlineData("бы", "\"бы\"")]
    [InlineData("поисковая с", "\"поисковая\" \"с\"")]
    // кавычки/скобки/OR/NEAR/двоеточие — разделители, не язык запросов
    [InlineData("foo(bar", "\"foo\" \"bar\"*")]
    [InlineData("foo:bar", "\"foo\" \"bar\"*")]
    [InlineData("a OR b", "\"a\" \"OR\" \"b\"")]
    [InlineData("NEAR(a b)", "\"NEAR\" \"a\" \"b\"")]
    [InlineData("привет \"мир\"!", "\"привет\" \"мир\"*")]
    [InlineData("  поиск  ", "\"поиск\"*")]
    public void BuildMatchExpression_СобираетПараметрИзТокенов(string q, string expected) =>
        ChatSearchText.BuildMatchExpression(q).Should().Be(expected);

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("…!?.,")] // ни одного letter/digit-токена — content-ветки нет
    public void BuildMatchExpression_БезТокенов_ВозвращаетNull(string q) =>
        ChatSearchText.BuildMatchExpression(q).Should().BeNull();

    [Fact]
    public void TokenizeQuery_ТокеныПоUnicodeLettersDigits() =>
        ChatSearchText.TokenizeQuery("привет, мир! 123 café").Should().Equal("привет", "мир", "123", "café");

    // ---------- snippet → parts ----------

    [Fact]
    public void ParseSnippet_РазбираетМаркерыВParts_БезСырогоMarkup()
    {
        var parts = ChatSearchIndex.ParseSnippet("контекст [поиск]овый хвост");

        parts.Should().Equal(
            new SearchPart("контекст ", false),
            new SearchPart("поиск", true),
            new SearchPart("овый хвост", false));
    }

    [Fact]
    public void ParseSnippet_ПустойСниппет_ПустыеParts() =>
        ChatSearchIndex.ParseSnippet("").Should().BeEmpty();
}
