using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services;

// Докачка истории чата по курсору (Перф-2 B5): клиент, у которого лента уже в памяти,
// просит только хвост — записи после последней, которую он имеет. Сервер сверяет отпечаток
// ПРЕФИКСА (хэш всех записей от начала до курсора включительно): совпал — отдаёт хвост, не
// совпал (история переписана: правка записи в середине, откат, --resume, обрезка) — признак
// reset и полная история. Без курсора — прежний контракт (плоский массив), чтобы не ломать
// офлайн-кэш, MCP и старые клиенты.
//
// Отпечаток именно префикса, а не одной записи: аккумулятор правит записи прошлых ходов
// уже после их конца (дочерний вызов доживающего фонового агента дописывает result в
// tool_use — TurnAccumulator.FindTool ищет и в _history), и отпечаток одной записи-якоря
// такую правку не увидел бы — клиент навсегда остался бы с крутящимся спиннером.
//
// Выделена из контроллера как чистая функция над уже загруженным списком — как
// ChatHistoryPaginator: тестится без файлов и I/O, контроллер остаётся тонким.
public static class ChatHistoryTail
{
    // Опции сериализации отпечатка — как у HTTP-ответа истории: web-дефолты (camelCase) +
    // enum строками (Program.cs AddJsonOptions). Клиент отпечаток не вычисляет (JS
    // JSON.stringify ≠ C# JsonSerializer), а эхоит тот, что сервер сам ему выдал, —
    // совпадение гарантировано по построению.
    private static readonly JsonSerializerOptions FpOptions = new(JsonSerializerDefaults.Web)
    {
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    // Якорь — индекс последней записи, завершающей ход (result/error/interrupted). Всё до
    // неё включительно — завершённые ходы; идущий ход (хвост после якоря) нестабилен, и
    // сервер отдаёт его всегда. -1 — завершённого хода ещё не было.
    public static int AnchorIndex(IReadOnlyList<StoredMessage> history)
    {
        for (var i = history.Count - 1; i >= 0; i--)
            if (history[i] is StoredResultMessage or StoredErrorMessage or StoredInterruptedMessage)
                return i;
        return -1;
    }

    // Отпечаток префикса history[0..upTo] включительно: SHA-256 по JSON записей, первые
    // 8 байт в hex (16 символов, 64 бита — коллизия в пределах одной истории исключена).
    public static string? PrefixFingerprint(IReadOnlyList<StoredMessage> history, int upTo) =>
        Hashes(history, upTo, -1).AtFp;

    // Все отпечатки префиксов history[0..i] за ОДИН проход: i-й элемент — SHA-256(0..i).
    // Кэш (PrefixFingerprintCache) держит этот массив по (csid, версия истории) и отдаёт его
    // Compute: atFp/anchorFp становятся O(1)-выбором, а не пересчётом хэша на каждый запрос
    // с курсором (для 2,5 МБ истории это десятки мс на запрос).
    public static string[] AllPrefixFingerprints(IReadOnlyList<StoredMessage> history)
    {
        var n = history.Count;
        var result = new string[n];
        if (n == 0) return result;
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        for (var i = 0; i < n; i++)
        {
            hash.AppendData(JsonSerializer.SerializeToUtf8Bytes(history[i], FpOptions));
            hash.AppendData("\n"u8);
            result[i] = Hex(hash.GetCurrentHash());
        }
        return result;
    }

    // Один проход по префиксу даёт оба отпечатка (под курсором и под якорем): история до
    // 2,5 МБ, второй проход удвоил бы цену запроса.
    private static (string? AtFp, string? AnchorFp) Hashes(IReadOnlyList<StoredMessage> history, int at, int anchor)
    {
        var last = Math.Max(at, anchor);
        if (last < 0) return (null, null);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        string? atFp = null, anchorFp = null;
        for (var i = 0; i <= last; i++)
        {
            hash.AppendData(JsonSerializer.SerializeToUtf8Bytes(history[i], FpOptions));
            hash.AppendData("\n"u8);
            if (i == at) atFp = Hex(hash.GetCurrentHash());
            if (i == anchor) anchorFp = Hex(hash.GetCurrentHash());
        }
        return (atFp, anchorFp);
    }

    private static string Hex(byte[] hash) => Convert.ToHexString(hash, 0, 8).ToLowerInvariant();

    // Общий оконный конверт обеих history-ручек (W3 A1): страница и хвост описаны одинаково.
    // Reset=true — клиенту заменять своё окно (Messages = страница хвоста, а с limit — её
    // последние записи); Reset=false — дописывать хвост или раннюю страницу.
    // AnchorIndex/AnchorFp — новый курсор докачки (последняя завершённая запись и отпечаток
    // её префикса); -1/null — завершённого хода нет. Они глобальные индексы всей истории,
    // даже когда якорь лежит раньше выданного окна.
    // Start — абсолютный индекс первой записи Messages; Total — сырая длина истории;
    // HasMore — до start есть более ранние записи; Cursor — эксклюзивный before следующей
    // ранней страницы (= Start, null когда дошли до начала).
    public sealed record HistoryWindow(
        bool Reset,
        IReadOnlyList<StoredMessage> Messages,
        int AnchorIndex,
        string? AnchorFp,
        int Start,
        int Total,
        bool HasMore,
        int? Cursor);

    // after — индекс последней записи, которая у клиента уже есть; fp — отпечаток её
    // префикса (от сервера). before — эксклюзивная верхняя граница ранней страницы; с fp
    // (W3 A1) это проверка текущего якоря клиента: не совпал — абсолютные индексы больше
    // нельзя склеивать, ответ — reset с хвостовой страницей; без fp — прежняя пагинация.
    // limit — размер первой/reset-страницы и ранних страниц; успешный хвост после after
    // никогда не режет (это потеряло бы новые события). history — полная история сервера
    // в момент запроса. prefixFps — готовые отпечатки всех префиксов (из PrefixFingerprintCache):
    // atFp/anchorFp берутся из них за O(1) вместо пересчёта хэша; null — чистый путь (тесты, без кэша).
    public static HistoryWindow Compute(
        IReadOnlyList<StoredMessage> history, int? after, string? fp,
        int? limit = null, int? before = null, string[]? prefixFps = null)
    {
        var total = history.Count;
        var anchor = AnchorIndex(history);

        // Отпечаток префикса до индекса i: из готового массива (O(1)) либо пересчёт (чистый путь)
        string? FpAt(int i) =>
            i < 0 ? null
            : prefixFps is not null && i < prefixFps.Length ? prefixFps[i]
            : Hashes(history, i, i).AtFp;

        // ——— after>=0: докачка хвоста по курсору ———
        if (after is >= 0)
        {
            var at = after.Value;

            // Курсор вне истории — она стала короче (откат/обрезка). Отпечаток префикса не
            // совпал — что-то до курсора переписано: индексы и содержимое нельзя считать
            // общими. Оба — reset: с limit хвостовая страница, без limit — прежняя полная.
            if (at >= total || !string.Equals(FpAt(at), fp, StringComparison.Ordinal))
                return ResetWindow(history, limit, anchor, FpAt(anchor));

            // Совпало — всё до курсора у клиента и на сервере одно и то же; отдаём только хвост,
            // limit его не режет (срезанные хвостом новые события клиент бы потерял)
            var tail = new List<StoredMessage>(total - at - 1);
            for (var i = at + 1; i < total; i++)
                tail.Add(history[i]);
            var start = at + 1;
            return new HistoryWindow(false, tail, anchor, FpAt(anchor), start, total,
                start > 0, start > 0 ? start : null);
        }

        // after=-1 — «ленты нет»: без before это первый кадр (reset: с limit — хвостовая
        // страница, без limit — прежняя полная история); с before — ранняя страница, как без after
        if (after == -1 && before is null)
            return ResetWindow(history, limit, anchor, FpAt(anchor));

        // Ни after, ни before, ни limit — прежний контракт: полная история, reset не ставим
        // (контроллеры этот случай отдают плоским массивом до вызова — здесь он сохранён
        // как чистый смысл функции без курсора)
        if (before is null && limit is null)
            return new HistoryWindow(false, history, anchor, FpAt(anchor), 0, total, false, null);

        // ——— ветка страницы: limit и/или before без живого курсора after ———
        var page = ChatHistoryPaginator.Slice(history, limit, before);

        // Новый клиент присылает fp своего якоря: он не сходится с теперешним anchorFp
        // сервера — история за окном клиента переписана, абсолютные индексы не склеиваются:
        // reset с хвостовой страницей. Без fp — прежняя пагинация без reset.
        if (fp is not null && !string.Equals(fp, FpAt(anchor), StringComparison.Ordinal))
            return ResetWindow(history, limit, anchor, FpAt(anchor));

        return new HistoryWindow(false, page.Messages, anchor, FpAt(anchor),
            page.Start, total, page.HasMore, page.Cursor);
    }

    // Ответ reset: без limit — прежняя полная история; с limit — хвостовая страница
    // (последние min(clamp(limit), total) записи), ранние догружаются по cursor.
    private static HistoryWindow ResetWindow(
        IReadOnlyList<StoredMessage> history, int? limit, int anchor, string? anchorFp)
    {
        var total = history.Count;
        if (limit is null)
            return new HistoryWindow(true, history, anchor, anchorFp, 0, total, false, null);

        var take = Math.Clamp(limit.Value, 1, ChatHistoryPaginator.MaxLimit);
        var start = Math.Max(0, total - take);
        var page = new List<StoredMessage>(total - start);
        for (var i = start; i < total; i++)
            page.Add(history[i]);
        return new HistoryWindow(true, page, anchor, anchorFp, start, total,
            start > 0, start > 0 ? start : null);
    }
}

// Кэш отпечатков префиксов истории (Перф-3 B8): SHA-256 префикса 2,5 МБ-истории на каждый
// запрос с курсором — десятки мс. Массив AllPrefixFingerprints считается ОДИН раз на версию
// истории и переиспользуется: версия = LastWriteUtc файла history.json (тот же признак
// актуальности, что в ProjectFileSessionsIndex) + длина списка (страховка от живого
// аккумулятора, который дописал запись ещё без записи на диск). Ключ — csid, а csid уникален
// per-чат и per-владелец, поэтому изоляция per-owner не нарушается.
public class PrefixFingerprintCache
{
    // Потолок размера: кэш — оптимизация, не источник правды. Без него записи удалённых
    // чатов жили бы вечно (Perf-3 B10, п.2). При переполнении вытесняем давно не
    // пересчитанные (см. TrimIfOverLimit) — вытесненный чат просто пересчитает отпечатки
    // при следующем доступе, корректность не страдает.
    private const int DefaultMaxEntries = 1024;

    private sealed record Entry(DateTime? Version, int Count, string[] Fps, long LastRecompute);

    private readonly ChatHistoryService _history;
    private readonly int _maxEntries;

    // Ключ — ClaudeSessionId (история лежит по нему, не по Session.Id); совпадает с
    // SessionManager.HistoryKeyOf. Сторож границ: ChatHistoryService — спинка, не вертикаль.
    private readonly ConcurrentDictionary<string, Entry> _cache = new();
    // Монотонный счётчик пересчётов: метка «насколько свежа запись» для вытеснения
    private long _recomputeCounter;

    public PrefixFingerprintCache(ChatHistoryService history) : this(history, DefaultMaxEntries) { }

    // Для тестов: свой потолок, чтобы вытеснение проверялось без тысячи записей
    internal PrefixFingerprintCache(ChatHistoryService history, int maxEntries)
    {
        _history = history;
        _maxEntries = maxEntries;
    }

    // Для тестов: наблюдаемый размер (в проде не читается)
    internal int Count => _cache.Count;

    // Готовые отпечатки всех префиксов истории: из кэша при совпадении версии, иначе пересчёт.
    public string[] GetOrCompute(string csid, IReadOnlyList<StoredMessage> messages)
    {
        var version = _history.LastWriteUtc(csid);
        if (_cache.TryGetValue(csid, out var entry) && entry.Version == version && entry.Count == messages.Count)
            return entry.Fps;
        var fps = ChatHistoryTail.AllPrefixFingerprints(messages);
        _cache[csid] = new Entry(version, messages.Count, fps, Interlocked.Increment(ref _recomputeCounter));
        TrimIfOverLimit();
        return fps;
    }

    // Вытеснение при переполнении: убираем давно не пересчитанные (наименьшая метка) до
    // половины лимита (гистерезис — не вытесняем на каждом запросе). Метка ставится на
    // пересчёте, а не на чтении: стабильная (не пишущаяся) история — самая старая и первой
    // уходит, а активно пишущаяся — свежая и остаётся. Per-read записи нет — hot-path дёшевый.
    private void TrimIfOverLimit()
    {
        if (_cache.Count <= _maxEntries) return;
        var target = _maxEntries / 2;
        var snapshot = _cache.ToArray();
        Array.Sort(snapshot, (a, b) => a.Value.LastRecompute.CompareTo(b.Value.LastRecompute));
        for (var i = 0; i < snapshot.Length - target; i++)
            _cache.TryRemove(snapshot[i].Key, out _);
    }
}
