using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Докачка истории по курсору (Перф-2 B5): чистая функция ChatHistoryTail.Compute —
// хвост при совпадении отпечатка префикса, reset при расхождении/выходе за пределы,
// полный список без курсора. Якорь — последняя завершающая запись хода.
public class ChatHistoryTailTests
{
    private static List<StoredMessage> DoneTurn() =>
    [
        new StoredUserMessage("привет"),
        new StoredTextMessage("ответ"),
        new StoredResultMessage("success", 10, 1),
    ];

    // Два завершённых хода: якорь первого — индекс 2, финальный — индекс 5
    private static List<StoredMessage> TwoTurns() =>
    [
        new StoredUserMessage("первый"),
        new StoredTextMessage("ответ 1"),
        new StoredResultMessage("success", 10, 1),
        new StoredUserMessage("второй"),
        new StoredTextMessage("ответ 2"),
        new StoredResultMessage("success", 20, 2),
    ];

    [Fact]
    public void PrefixFingerprint_ОдинаковыйПрефикс_ОдинаковыйОтпечаток()
    {
        ChatHistoryTail.PrefixFingerprint(TwoTurns(), 2).Should().Be(ChatHistoryTail.PrefixFingerprint(TwoTurns(), 2));
    }

    [Fact]
    public void PrefixFingerprint_ПрефиксыРазнойДлины_РазныеОтпечатки()
    {
        var h = TwoTurns();
        ChatHistoryTail.PrefixFingerprint(h, 2).Should().NotBe(ChatHistoryTail.PrefixFingerprint(h, 5));
    }

    [Fact]
    public void PrefixFingerprint_ПозднийResultВToolUseВСередине_МеняетОтпечаток()
    {
        // Фоновый агент дописывает result в tool_use прошлого хода уже после его конца:
        // отпечаток одной записи-якоря это не увидел бы, префикса — видит
        var tu = new StoredToolUseMessage { Id = "t1", Name = "Task", Input = "{}" };
        List<StoredMessage> h =
        [
            new StoredUserMessage("в"), tu, new StoredResultMessage("success", 10, 1),
        ];
        var before = ChatHistoryTail.PrefixFingerprint(h, 2);
        tu.Result = "агент закончил";
        ChatHistoryTail.PrefixFingerprint(h, 2).Should().NotBe(before);
    }

    [Fact]
    public void AnchorIndex_ЗавершённыйХод_ИндексResult()
    {
        ChatHistoryTail.AnchorIndex(TwoTurns()).Should().Be(5);
    }

    [Fact]
    public void AnchorIndex_ТолькоИдущийХод_МинусОдин()
    {
        List<StoredMessage> h = [new StoredUserMessage("в"), new StoredTextMessage("печатаю")];
        ChatHistoryTail.AnchorIndex(h).Should().Be(-1);
    }

    // Якорь — любая завершающая запись хода, не только result: error и interrupted тоже
    // завершают ход, и курсор должен вставать на них (Перф-3 B8)
    [Fact]
    public void AnchorIndex_ЗавершённыйХодОшибка_ИндексError()
    {
        List<StoredMessage> h =
        [
            new StoredUserMessage("в"),
            new StoredTextMessage("печатаю"),
            new StoredErrorMessage("сбой"),
        ];
        ChatHistoryTail.AnchorIndex(h).Should().Be(2);
    }

    [Fact]
    public void AnchorIndex_ЗавершённыйХодПрерывание_ИндексInterrupted()
    {
        List<StoredMessage> h =
        [
            new StoredUserMessage("в"),
            new StoredTextMessage("печатаю"),
            new StoredInterruptedMessage(),
        ];
        ChatHistoryTail.AnchorIndex(h).Should().Be(2);
    }

    // Несколько завершающих записей — якорь на ПОСЛЕДНЕЙ (конец последнего хода), не на первой
    [Fact]
    public void AnchorIndex_НесколькоЗавершающих_Последняя()
    {
        List<StoredMessage> h =
        [
            new StoredUserMessage("1"), new StoredResultMessage("success", 10, 1),
            new StoredUserMessage("2"), new StoredErrorMessage("сбой"),
        ];
        ChatHistoryTail.AnchorIndex(h).Should().Be(3);
    }

    // Путь с кэшем (prefixFps из AllPrefixFingerprints) даёт тот же результат, что чистый:
    // O(1)-выбор из готового массива эквивалентен пересчёту хэша (Перф-3 B8)
    [Fact]
    public void Compute_СКэшемОтпечатков_РезультатТотЖе()
    {
        var history = TwoTurns();
        var fp = ChatHistoryTail.PrefixFingerprint(history, 2);
        var pure = ChatHistoryTail.Compute(history, after: 2, fp);
        var cached = ChatHistoryTail.Compute(history, after: 2, fp, prefixFps: ChatHistoryTail.AllPrefixFingerprints(history));
        cached.Reset.Should().Be(pure.Reset);
        cached.AnchorIndex.Should().Be(pure.AnchorIndex);
        cached.AnchorFp.Should().Be(pure.AnchorFp);
        // Хвост — те же объекты истории (два разных списка, но элементы — ссылки на те же записи)
        cached.Messages.Should().HaveSameCount(pure.Messages);
        for (var i = 0; i < pure.Messages.Count; i++)
            cached.Messages[i].Should().BeSameAs(pure.Messages[i]);
    }

    [Fact]
    public void Compute_БезКурсора_ПолнаяИсторияБезReset()
    {
        var history = TwoTurns();
        var r = ChatHistoryTail.Compute(history, after: null, fp: null);
        r.Reset.Should().BeFalse();
        r.Messages.Should().BeSameAs(history);
        r.AnchorIndex.Should().Be(5);
        r.AnchorFp.Should().Be(ChatHistoryTail.PrefixFingerprint(history, 5));
    }

    [Fact]
    public void Compute_КурсорВКонце_ПустойХвост()
    {
        var history = DoneTurn(); // якорь = 2
        var r = ChatHistoryTail.Compute(history, after: 2, ChatHistoryTail.PrefixFingerprint(history, 2));
        r.Reset.Should().BeFalse();
        r.Messages.Should().BeEmpty();
        r.AnchorIndex.Should().Be(2);
    }

    [Fact]
    public void Compute_КурсорВСередине_ХвостПослеКурсора()
    {
        var history = TwoTurns();
        var r = ChatHistoryTail.Compute(history, after: 2, ChatHistoryTail.PrefixFingerprint(history, 2));
        r.Reset.Should().BeFalse();
        r.Messages.Should().HaveCount(3);
        r.Messages[0].Should().BeSameAs(history[3]);
        r.AnchorIndex.Should().Be(5);
        r.AnchorFp.Should().Be(ChatHistoryTail.PrefixFingerprint(history, 5));
    }

    [Fact]
    public void Compute_НесходящийсяОтпечаток_ResetИПолнаяИстория()
    {
        var history = DoneTurn();
        var r = ChatHistoryTail.Compute(history, after: 2, fp: "не-тот-отпечаток");
        r.Reset.Should().BeTrue();
        r.Messages.Should().BeSameAs(history);
    }

    [Fact]
    public void Compute_ПравкаЗаписиДоКурсора_Reset()
    {
        // Клиент взял отпечаток, потом запись ДО курсора переписали — reset, а не тихий хвост
        var tu = new StoredToolUseMessage { Id = "t1", Name = "Task", Input = "{}" };
        List<StoredMessage> h = [new StoredUserMessage("в"), tu, new StoredResultMessage("success", 1, 1)];
        var fp = ChatHistoryTail.PrefixFingerprint(h, 2);
        tu.Result = "поздний результат";
        ChatHistoryTail.Compute(h, after: 2, fp).Reset.Should().BeTrue();
    }

    [Fact]
    public void Compute_КурсорЗаПределами_Reset()
    {
        var history = DoneTurn();
        var r = ChatHistoryTail.Compute(history, after: 99, fp: "x");
        r.Reset.Should().BeTrue();
        r.Messages.Should().BeSameAs(history);
    }

    [Fact]
    public void Compute_МинусОдин_ResetИЯкорьДляПервойЗагрузки()
    {
        // after=-1 — «ленты нет, дай всё и якорь»: так клиент получает первый курсор
        var history = TwoTurns();
        var r = ChatHistoryTail.Compute(history, after: -1, fp: null);
        r.Reset.Should().BeTrue();
        r.Messages.Should().BeSameAs(history);
        r.AnchorIndex.Should().Be(5);
        r.AnchorFp.Should().NotBeNullOrEmpty();
    }

    [Fact]
    public void Compute_БезЗавершённогоХода_ЯкорьМинусОдин()
    {
        List<StoredMessage> history = [new StoredUserMessage("в"), new StoredTextMessage("печатаю")];
        var r = ChatHistoryTail.Compute(history, after: null, fp: null);
        r.AnchorIndex.Should().Be(-1);
        r.AnchorFp.Should().BeNull();
    }

    // --- Оконный контракт (W3 A1): limit у initial/reset, окно в конверте, паритет страниц ---

    // Генератор длинной истории с завершённым ходом в конце: якорь = N-1, msg-0 — самое старое
    private static List<StoredMessage> History(int n)
    {
        var h = Enumerable.Range(0, n - 1).Select(i => (StoredMessage)new StoredTextMessage($"msg-{i}")).ToList();
        h.Add(new StoredResultMessage("success", 10, 1));
        return h;
    }

    [Fact]
    public void Compute_ПервыйКадрAfterMinusOneLimit_ResetХвостоваяСтраницаСОкном()
    {
        var history = History(150);
        var r = ChatHistoryTail.Compute(history, after: -1, fp: null, limit: 100);

        r.Reset.Should().BeTrue();
        r.Messages.Should().HaveCount(100, "первый кадр — не больше limit записей");
        r.Messages[0].Should().BeSameAs(history[50]);
        r.Messages[^1].Should().BeSameAs(history[149]);
        r.Start.Should().Be(50, "start — абсолютный индекс первой записи окна");
        r.Total.Should().Be(150, "total — сырая длина истории");
        r.HasMore.Should().BeTrue();
        r.Cursor.Should().Be(50, "cursor — эксклюзивный before следующей ранней страницы");
        r.AnchorIndex.Should().Be(149);
        r.AnchorFp.Should().NotBeNullOrEmpty();
    }

    [Fact]
    public void Compute_ResetСЛимитом_ХвостоваяСтраницаНеПолнаяИстория()
    {
        // Мутация «reset отдаёт полную историю» краснеет здесь и в следующем тесте
        var history = History(150);

        var mismatch = ChatHistoryTail.Compute(history, after: 2, fp: "не-тот-отпечаток", limit: 100);
        mismatch.Reset.Should().BeTrue();
        mismatch.Messages.Should().HaveCount(100);
        mismatch.Start.Should().Be(50);

        var beyond = ChatHistoryTail.Compute(history, after: 999, fp: "x", limit: 100);
        beyond.Reset.Should().BeTrue();
        beyond.Messages.Should().HaveCount(100);
        beyond.Start.Should().Be(50);
    }

    [Fact]
    public void Compute_ResetБезЛимита_ПрежняяПолнаяИстория()
    {
        var history = History(150);
        var r = ChatHistoryTail.Compute(history, after: -1, fp: null);
        r.Reset.Should().BeTrue();
        r.Messages.Should().BeSameAs(history);
        r.Start.Should().Be(0);
        r.HasMore.Should().BeFalse();
        r.Cursor.Should().BeNull();
    }

    [Fact]
    public void Compute_ResetЛимитБольшеИстории_ВсяИсторияОкномБезHasMore()
    {
        var history = History(10);
        var r = ChatHistoryTail.Compute(history, after: -1, fp: null, limit: 100);
        r.Reset.Should().BeTrue();
        r.Messages.Should().HaveCount(10);
        r.Start.Should().Be(0);
        r.HasMore.Should().BeFalse();
        r.Cursor.Should().BeNull();
    }

    [Fact]
    public void Compute_УспешныйХвостСЛимитом_НеРжется()
    {
        // Хвост после совпавшего after — все новые записи: limit их режет — клиент потеряет события
        var history = History(150);
        var r = ChatHistoryTail.Compute(history, after: 100, ChatHistoryTail.PrefixFingerprint(history, 100), limit: 10);

        r.Reset.Should().BeFalse();
        r.Messages.Should().HaveCount(49, "хвост [101..150) целиком, несмотря на limit=10");
        r.Start.Should().Be(101);
        r.Total.Should().Be(150);
        r.HasMore.Should().BeTrue();
        r.Cursor.Should().Be(101);
    }

    [Fact]
    public void Compute_РанняяСтраницаBeforeСFpЯкоря_СтраницаДо100СОкном()
    {
        var history = History(350);
        var anchorFp = ChatHistoryTail.PrefixFingerprint(history, 349);

        var r = ChatHistoryTail.Compute(history, after: null, fp: anchorFp, limit: 100, before: 250);

        r.Reset.Should().BeFalse();
        r.Messages.Should().HaveCount(100);
        r.Messages[0].Should().BeSameAs(history[150]);
        r.Start.Should().Be(150);
        r.Total.Should().Be(350);
        r.HasMore.Should().BeTrue();
        r.Cursor.Should().Be(150);
        r.AnchorIndex.Should().Be(349, "якорь остаётся глобальным, даже когда лежит за пределами окна");
    }

    [Fact]
    public void Compute_РанняяСтраницаBeforeБезFp_ПрежняяПагинацияБезReset()
    {
        var history = History(350);
        var r = ChatHistoryTail.Compute(history, after: null, fp: null, limit: 100, before: 250);

        r.Reset.Should().BeFalse();
        r.Messages.Should().HaveCount(100);
        r.Start.Should().Be(150);
        r.HasMore.Should().BeTrue();
        r.Cursor.Should().Be(150);
    }

    [Fact]
    public void Compute_РанняяСтраницаНесовпадениеFp_ResetХвостовойСтраницей()
    {
        var history = History(350);
        var r = ChatHistoryTail.Compute(history, after: null, fp: "не-тот-отпечаток", limit: 100, before: 250);

        r.Reset.Should().BeTrue();
        r.Messages.Should().HaveCount(100);
        r.Start.Should().Be(250);
        r.HasMore.Should().BeTrue();
        r.Cursor.Should().Be(250);
    }

    [Fact]
    public void Compute_ЯкорьЗаОкном_ЯкорьГлобальный()
    {
        // Якорь (149) лежит за выданной ранней страницей [0..100) — поля якоря всё равно глобальные
        var history = History(150);
        var r = ChatHistoryTail.Compute(history, after: null, fp: null, limit: 100, before: 100);
        r.Start.Should().Be(0);
        r.Messages.Should().HaveCount(100);
        r.HasMore.Should().BeFalse();
        r.AnchorIndex.Should().Be(149);
        r.AnchorFp.Should().NotBeNullOrEmpty();
    }

    [Fact]
    public void Compute_ЛимитПриРаннейСтранице_ClampMaxLimit()
    {
        var history = History(600);
        var r = ChatHistoryTail.Compute(history, after: null, fp: null, limit: 100_000, before: 600);
        r.Messages.Should().HaveCount(500, "MaxLimit=500 прежний");
        r.Start.Should().Be(100);
    }

    [Fact]
    public void Compute_ПустаяИсторияAfterMinusOneLimit_ПустоеОкноБезHasMore()
    {
        var r = ChatHistoryTail.Compute([], after: -1, fp: null, limit: 100);
        r.Reset.Should().BeTrue();
        r.Messages.Should().BeEmpty();
        r.Start.Should().Be(0);
        r.Total.Should().Be(0);
        r.HasMore.Should().BeFalse();
        r.Cursor.Should().BeNull();
        r.AnchorIndex.Should().Be(-1);
    }
}
