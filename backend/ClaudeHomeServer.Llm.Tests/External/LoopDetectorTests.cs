using ClaudeHomeServer.Services.Llm.External;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.External;

// Предохранитель от петли (шаг L2): порт класса ДетекторПетли из
// tools/thinking-strip-proxy/proxy.py (строки 1732–1825). Порог повторов
// (3-й повтор — true, 2-й — false), порог MinWords, отсутствие ложных
// срабатываний на таблицах с малым числом разных слов, на повторе кода внутри
// ```-забора и на шаблоне «Let me read the file A … file B …» (имена меняются
// — span не подтверждается); забор кода сбрасывается на NewBlock; хвост
// недописанного слова закрывается; секция ExternalLlm:LoopGuard биндится
// из конфигурации живьём.
public class LoopDetectorTests
{
    // Дефолтные пороги из LOOP_* (proxy.py:332–336): окно 400, n-грамма 10,
    // 3 повтора, 120 слов, span 30.
    private static LoopDetector DefaultDetector() => new(400, 10, 3, 120, 30);

    // Фраза ровно из Ngram=10 разных слов: вся фраза — одна n-грамма.
    private const string Phrase = "раз два три четыре пять шесть семь восемь девять десять";

    // Кусок в 30 слов (= Span): при трёх повторах сверка span проходит
    // (первое прежнее вхождение заканчивается на слове 29 ≥ span-1).
    private static string Block30() =>
        string.Join(' ', Enumerable.Range(0, 30).Select(i => $"word{i}"));

    // (1) Порог повторов: фраза из 10 слов, три повтора — 3-й повтор даёт
    //     true, 2-й ещё false (MinWords=20 снят с порога 2-го повтора:
    //     20 слов накоплено, блокирует именно нехватка повторов).
    //     Мутация: Repeats 3 → 2: 2-й повтор сработал бы, тест покраснел бы
    //     на втором BeFalse.
    [Fact]
    public void RepeatsThreshold_ThirdRepeatTrue_SecondFalse()
    {
        var d = new LoopDetector(400, 10, 3, 20, 10);
        d.Feed(Phrase + " ").Should().BeFalse("после 1-го повтора");
        d.Feed(Phrase + " ").Should().BeFalse("после 2-го повтора: вхождений 2, порог 3");
        d.Feed(Phrase + " ").Should().BeTrue("после 3-го повтора: 3 вхождения в окне");
        // Повторный вызов после срабатывания тоже true (петля защёлкнута).
        d.Feed("совсем другой текст").Should().BeTrue("петля защёлкнута");
    }

    // (2) Порог MinWords: 30-словный блок × 3 = 90 слов — при дефолтном
    //     MinWords=120 3-й повтор не срабатывает; тот же вход при MinWords=90
    //     срабатывает — блокирует именно порог накопленных слов.
    //     Мутация: убрать проверку _total < _minWords → первая половина
    //     покраснела бы (сработало бы на 90 словах).
    [Fact]
    public void MinWordsThreshold_ShortTextWithRepeat_StaysFalse()
    {
        var block = Block30();
        var d = DefaultDetector();
        for (var i = 1; i <= 3; i++)
            d.Feed(block + " ").Should().BeFalse($"повтор {i}: 30×{i} слов < 120");

        var d2 = new LoopDetector(400, 10, 3, 90, 30);
        d2.Feed(block + " ").Should().BeFalse();
        d2.Feed(block + " ").Should().BeFalse();
        d2.Feed(block + " ").Should().BeTrue("MinWords=90: 3-й повтор срабатывает");
    }

    // (3) Табличная строка «| да | да | да |» × 50 (150 значимых слов —
    //     MinWords пройден): у всех k-грамм одно и то же слово «да», петлёй
    //     не считается — это ячейки таблицы, а не повтор мысли.
    //     Мутация: убрать проверку distinctAlpha → тест покраснел бы.
    [Fact]
    public void TableRow_FewDistinctWords_NotLoop()
    {
        var d = DefaultDetector();
        var row = "| да | да | да |";
        for (var i = 1; i <= 50; i++)
            d.Feed(row + "\n").Should().BeFalse($"строка {i}: 3×{i} слов «да», разных — 1");
    }

    // (4) ```-забор: повтор кода внутри забора не считается (false); тот же
    //     повтор вне забора — петля (true).
    //     Мутация: не отслеживать _inCode → первая половина покраснела бы.
    [Fact]
    public void CodeFence_RepeatInsideNotCounted_OutsideIsLoop()
    {
        var block = Block30();
        var fenced = "```\n" + string.Join("\n", Enumerable.Repeat(block, 3)) + "\n```\n";
        fenced.Should().NotBeNullOrWhiteSpace();
        // Забор открывается и закрывается: ни одно слово внутрь не попало.
        var d = new LoopDetector(400, 10, 3, 85, 30);
        d.Feed(fenced).Should().BeFalse("весь повтор внутри ```-забора");

        var d2 = new LoopDetector(400, 10, 3, 85, 30);
        d2.Feed(block + " ").Should().BeFalse();
        d2.Feed(block + " ").Should().BeFalse();
        d2.Feed(block + " ").Should().BeTrue("тот же повтор вне забора — петля");
    }

    // (5) Шаблон «Let me read the file A … Let me read the file B …»: 11-словные
    //     предложения, имя файла меняется. Границная k-грамма «to understand how
    //     the system works let me read the» повторяется на каждом стыке (кандидат
    //     проходит: вхождений ≥ 3, слов ≥ 120), но span-сверка падает: шаг
    //     повтора 11 слов, и на позициях имён файлы различаются.
    //     Мутация (критерий c4): убрать сверку span (foreach по previous) →
    //     кандидат срабатывает на 3-м вхождении, тест краснеет; после отката —
    //     зелёный.
    [Fact]
    public void ChangingFileNameTemplate_SpanNotConfirmed_False()
    {
        var d = DefaultDetector();
        for (var i = 0; i < 12; i++)
            d.Feed($"Let me read the file{i}.cs to understand how the system works. ")
                .Should().BeFalse($"предложение {i + 1}: имена файлов меняются");
    }

    // (6) NewBlock на границе блока: недописанное слово закрывается (хвост
    //     уходит в обработку), забор кода не переносится в другой блок.
    //     Мутация: в NewBlock не обрабатывать _tail → слово «десять» потерялось
    //     бы (или склеилось бы со следующим), 3-й повтор не сработал бы,
    //     первая половина покраснела бы.
    [Fact]
    public void NewBlock_ClosesTailWord_AndResetsCodeFence()
    {
        // Хвост: дельта обрезана после 9-го слова, 10-е («десять») висит в хвосте.
        var d = new LoopDetector(400, 10, 3, 20, 10);
        d.Feed("раз два три четыре пять шесть семь восемь девять ").Should().BeFalse();
        d.Feed("десять").Should().BeFalse("дельта обрезала слово: хвост «десять» ещё не обработан");
        d.NewBlock(); // закрывает хвост: «десять» учтено, 1-й повтор собран целиком
        d.Feed("раз два три четыре пять шесть семь восемь девять десять ").Should().BeFalse();
        d.Feed("раз два три четыре пять шесть семь восемь девять десять ").Should().BeTrue(
            "3-й повтор: хвост закрыт NewBlock, фраза из 10 слов собрана трижды");

        // Забор кода не переносится в другой блок.
        var d2 = new LoopDetector(400, 10, 3, 85, 30);
        var block = Block30();
        d2.Feed("```\n" + block).Should().BeFalse("забор открыт, блок внутри — не считается");
        d2.NewBlock(); // забор не переносится: состояние сброшено
        d2.Feed(block + " ").Should().BeFalse();
        d2.Feed(block + " ").Should().BeFalse();
        d2.Feed(block + " ").Should().BeTrue("вне забора повтор — петля");
    }

    // (7) Биндинг секции: ExternalLlm:LoopGuard из конфигурации доходит до
    //     детектора — Repeats=2 и MinWords=20 дают срабатывание на 2-м
    //     повторе (при дефолтных Repeats=3 тот же вход не сработал бы).
    //     Ловит расхождение ключей секции и класса опций: если биндинг
    //     ExternalLlm:LoopGuard:* сломается, Repeats останется дефолтным 3
    //     и 2-й повтор не сработает — тест покраснеет.
    [Fact]
    public void Binding_LoopGuardSection_ReachesDetector()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string, string?>
            {
                ["ExternalLlm:LoopGuard:Repeats"] = "2",
                ["ExternalLlm:LoopGuard:MinWords"] = "20",
            }).Build();
        var opts = config.GetSection(ExternalLlmOptions.Section).Get<ExternalLlmOptions>()!;
        opts.LoopGuard.Repeats.Should().Be(2);
        opts.LoopGuard.MinWords.Should().Be(20);

        var d = new LoopDetector(opts.LoopGuard);
        var block = Block30(); // 30 слов = Span: сверка проходит на 2-м повторе
        d.Feed(block + " ").Should().BeFalse("1-й повтор");
        d.Feed(block + " ").Should().BeTrue("2-й повтор при Repeats=2 из конфига");
    }

    // (8) Дефолты секции LoopGuard — значения из LOOP_* (proxy.py:332–336).
    [Fact]
    public void Binding_LoopGuardDefaults()
    {
        var opts = new ExternalLlmOptions();
        opts.LoopGuard.Enabled.Should().BeTrue();
        opts.LoopGuard.Window.Should().Be(400);
        opts.LoopGuard.Ngram.Should().Be(10);
        opts.LoopGuard.Repeats.Should().Be(3);
        opts.LoopGuard.MinWords.Should().Be(120);
        opts.LoopGuard.Span.Should().Be(30);
        opts.LoopGuard.PresencePenalty.Should().Be(1.5);
    }
}