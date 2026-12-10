namespace ClaudeHomeServer.Services.Llm.External;

// Предохранитель от петли (шаг L2): порт класса ДетекторПетли из
// tools/thinking-strip-proxy/proxy.py (строки 1732–1825) — чистый класс без I/O
// и внешних зависимостей. Скользящее окно слов из дельт thinking/text; петля —
// повтор длинного куска Repeats раз в окне.
//
// Кандидат — n-грамма (Ngram слов), встретившаяся Repeats раз в окне.
// Подтверждение — последние Span слов дословно совпадают с тем же куском на
// каждом шаге повтора. Без подтверждения ловилась бы цепочка «Let me read the
// file A to understand how it works. Let me read the file B …»: 10 слов без
// имени файла повторяются каждое предложение, хотя мысль идёт вперёд.
// Настоящая петля повторяет весь кусок; имя файла меняется — нет.
//
// Слово, а не токен: токенизатора у прокси нет, а для повтора фраз разницы
// нет. Код внутри ```-заборов не считается (повтор строк в коде — норма), как
// и «слова» без букв и цифр — разделители таблиц, маркеры списков, эмодзи.
// Кусок с малым числом разных слов (да | да | да) петлёй не считается: это
// ячейки таблицы, а не повтор мысли.
public sealed class LoopDetector
{
    // Края слова, которые не делают его другим: пунктуация, разметка, маркеры
    // списков, ячейки таблиц (proxy.py:1732, _LOOP_TRIM).
    private static readonly char[] LoopTrim =
        "\"'`*_.,;:!?()[]{}<>«»“”‘’—–-|#>~".ToCharArray();

    private readonly int _window;
    private readonly int _ngram;
    private readonly int _repeats;
    private readonly int _minWords;
    private readonly int _span;

    // Хвост потока — deque с maxlen=Window+Span, абсолютные номера слов
    // (proxy.py:1756). List с RemoveAt(0): вытеснение не чаще одного за слово.
    private readonly List<string> _words = [];
    // (n-грамма, номер её последнего слова) по порядку (proxy.py:1757, окно).
    private readonly Queue<(string[] Gram, int End)> _gramWindow = new();
    // n-грамма -> номера последних слов её вхождений в окне (proxy.py:1758).
    private readonly Dictionary<string, Queue<int>> _positions = new();

    private int _total;        // всего принято слов (proxy.py:1759, всего)
    private string _tail = ""; // незаконченное слово: дельты режут слова где угодно
    private bool _inCode;      // внутри ```-забора (proxy.py:1761, в_коде)
    private string[]? _loop;   // n-грамма, на которой сработали (proxy.py:1762, петля)

    public LoopDetector(ExternalLoopGuardOptions options)
        : this(options.Window, options.Ngram, options.Repeats, options.MinWords, options.Span)
    {
    }

    public LoopDetector(int window, int ngram, int repeats, int minWords, int span)
    {
        _window = window;
        _ngram = ngram;
        _repeats = repeats;
        _minWords = minWords;
        // span = max(ngram, span) — proxy.py:1755: сверять нечего меньше n-граммы.
        _span = Math.Max(ngram, span);
    }

    // Начало блока: недописанное слово закончилось, забор кода не переходит
    // в другой блок (proxy.py:1764–1769, новый_блок).
    public void NewBlock()
    {
        if (_tail.Length > 0)
        {
            Word(_tail);
            _tail = "";
        }
        _inCode = false;
    }

    // True — петля. Повторный вызов после срабатывания тоже True
    // (proxy.py:1771–1780, усвоить).
    public bool Feed(string text)
    {
        if (_loop is not null) return true;
        if (string.IsNullOrEmpty(text)) return false;
        text = _tail + text;
        var words = text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (words.Length > 0 && !char.IsWhiteSpace(text[^1]))
        {
            // Последнее слово может быть недописано — оно уходит в хвост,
            // не обрабатывается до следующей дельты или NewBlock.
            _tail = words[^1];
            words = words[..^1];
        }
        else
        {
            _tail = "";
        }
        // any(...) в Python короткозамкнут: на первом True остальные слова
        // куска не обрабатываются — здесь тот же порядок.
        foreach (var w in words)
            if (Word(w)) return true;
        return false;
    }

    // Слово по абсолютному номеру с учётом вытесненных из хвоста (proxy.py:1782–1783).
    private string WordByNumber(int i) => _words[i - (_total - _words.Count)];

    private bool Word(string w)
    {
        if (w.Contains("```"))
        {
            // Нечётное число заборов в слове переворачивает состояние
            // (proxy.py:1786–1789): слово с забором в петлю не идёт.
            var count = 0;
            for (var idx = w.IndexOf("```", StringComparison.Ordinal); idx >= 0;
                 idx = w.IndexOf("```", idx + 3, StringComparison.Ordinal))
                count++;
            if (count % 2 == 1) _inCode = !_inCode;
            return false;
        }
        if (_inCode) return false;
        var norm = w.Trim(LoopTrim).ToLowerInvariant();
        if (norm.Length == 0 || !norm.Any(char.IsLetterOrDigit)) return false;
        _words.Add(norm);
        _total++;
        if (_words.Count > _window + _span) _words.RemoveAt(0);
        if (_total < _ngram) return false;
        var end = _total - 1;
        var g = _words.GetRange(_words.Count - _ngram, _ngram).ToArray();
        var key = Key(g);
        _gramWindow.Enqueue((g, end));
        if (!_positions.TryGetValue(key, out var occurrences))
            _positions[key] = occurrences = new Queue<int>();
        occurrences.Enqueue(end);
        // Вытеснение старых n-грамм из окна (proxy.py:1803–1808).
        while (_gramWindow.Count > 0 && _gramWindow.Peek().End <= end - _window + _ngram - 1)
        {
            var old = _gramWindow.Dequeue();
            var oldKey = Key(old.Gram);
            var oldOccurrences = _positions[oldKey];
            oldOccurrences.Dequeue();
            if (oldOccurrences.Count == 0) _positions.Remove(oldKey);
        }
        // Гейты кандидата (proxy.py:1809–1812): повторов достаточно, слов
        // накоплено достаточно, разных слов с буквами не мало.
        var distinctAlpha = g.Where(x => x.Any(char.IsLetter)).Distinct().Count();
        if (occurrences.Count < _repeats || _total < _minWords
            || distinctAlpha < Math.Max(3, _ngram / 3))
            return false;
        // прежние = вхождения[-repeats:-1] — последние repeats вхождений без
        // текущего (proxy.py:1813).
        var previous = occurrences
            .Skip(Math.Max(0, occurrences.Count - _repeats))
            .Take(Math.Max(0, _repeats - 1))
            .ToList();
        var start = end - _span + 1;
        if (previous.Count == 0)
        {
            // Вырожденный Repeats=1: в Python строка прежние[0] упала бы с
            // IndexError — здесь сверка пуста, петля срабатывает на первом
            // же вхождении.
            _loop = g;
            return true;
        }
        // Кусок для сверки уже выпал из памяти хвоста (proxy.py:1814–1816).
        if (start - (end - previous[0]) < _total - _words.Count) return false;
        // Подтверждение: последние span слов дословно совпадают с тем же
        // куском на каждом шаге повтора (proxy.py:1817–1821).
        foreach (var p in previous)
        {
            var step = end - p;
            for (var i = start; i <= end - _ngram; i++)
                if (WordByNumber(i) != WordByNumber(i - step)) return false;
        }
        _loop = g;
        return true;
    }

    // Ключ n-граммы для словаря вхождений. Слова раскрываются по пробелам и
    // пробела не содержат, поэтому склейка через пробел инъективна: разные
    // n-граммы одинаковой длины не склеятся в один ключ (в Python ключом
    // служит сам кортеж — proxy.py:1758).
    private static string Key(string[] g) => string.Join(' ', g);
}