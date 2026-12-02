using System.Collections.Concurrent;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services;

// Версия файла истории: mtime (тот же признак актуальности, что у PrefixFingerprintCache
// и ProjectFileSessionsIndex) плюс длина — страховка от гранулярности mtime: перезапись
// внутри той же секунды не сдвинула бы время, но меняет длину почти всегда.
// null — файла нет. Отрицательный мутабельный смысл отсутствует: снимок версии снимается
// с диска дважды (до и после чтения) и сравнивается как значение.
// Известное ограничение (хвост H3, ревью ee5a5d2f №6): на грубой ФС (exFAT/сетевые, гранулярность
// 2 с) перезапись той же длины в той же секунде версию не меняет — старый снимок ответил бы stale.
// На NTFS/ext4 (100 нс/нс) риск близок к нулю, а записи через сервис страхует Invalidate.
// Усиление ключа (счётчик записей или хэш префикса) — к шагу S3, здесь это задокументировано.
internal sealed record HistoryFileVersion(DateTime Mtime, long Length)
{
    public static HistoryFileVersion? Of(string path)
    {
        try
        {
            var fi = new FileInfo(path);
            if (!fi.Exists) return null;
            return new HistoryFileVersion(fi.LastWriteTimeUtc, fi.Length);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }
}

// Read-only LRU холодных снимков истории (волна 2, H3): повторное открытие неактивного
// чата не читает и не парсит history.json заново. Ключ — пара (csid, версия файла):
// hit только при точном совпадении mtime и длины; изменившийся файл старым снимком
// не отвечает. Записи/удаление истории инвалидируют ключ явно (SaveAsync/Delete), а гонка
// «файл поменялся во время чтения» отсекается проверкой версии до/после: расхождение —
// снимок отдаётся вызывающему, но в кэш не публикуется.
//
// Снимок разделяемый: Put замораживает список, читатели получают один и тот же
// неизменяемый список. Писатели в кэш не заходят вовсе — их путь это LoadAsync
// (свежий мутабельный список); гидратация аккумулятора, append/backfill и правка
// карточек остаются вне кэша по контракту.
// Контракт «read-only» держится и на элементах снимка (хвост H3, ревью ee5a5d2f №5):
// это те же объекты StoredMessage, разделяемые всеми читателями кэша, — читающий
// обязан НЕ мутировать их; нужна мутация — её путь LoadAsync, свой список.
//
// Вытеснение — LRU по размеру файла, с которого снят снимок: при переходе бюджета вытесняем
// давно не затребованные до половины бюджета (та же гистерезис-схема, что у
// PrefixFingerprintCache). Файл больше порога в монолитный снимок не помещается — для него
// работает сегментный read-cache (волна 3, C2): его разобранные сегменты публикуются здесь же,
// в этих же _entries и под этим же бюджетом (TryGetSegment/PutSegment) — «общий бюджет
// 256 МиБ без второго независимого потолка» держится по построению: один счётчик
// _totalBytes и один TrimIfOverBudget на оба вида записей. Ключ сегментной записи —
// «csid.имяСегмента»: csid валидирован SessionIdGuard (без точки), составной ключ не
// путается с монолитным; версия записи — версия источника поколения, из которого сегмент
// разобран (hit — только по ней, как у монолитного снимка).
//
// Бюджеты — из разреза chat-perf-wave2 (256 МиБ на процесс, 20 МиБ на файл); числа
// ждут решения Андрея, конфиг History:ReadCacheBudgetMiB / History:ReadCacheMaxFileMiB.
// Бюджет 0 — кэш выключен (тесты и стенды).
internal sealed class ChatHistoryReadCache
{
    private sealed class Entry
    {
        internal readonly HistoryFileVersion Version;
        internal readonly IReadOnlyList<StoredMessage> Snapshot;
        internal readonly long Size;
        // Метка «последнего запроса» (монотонный счётчик) — для порядка вытеснения.
        // Гонка за неё без атомарности допустима: LRU — эвристика вытеснения,
        // корректность (hit только по версии) от неё не зависит.
        internal long LastAccess;

        internal Entry(HistoryFileVersion version, IReadOnlyList<StoredMessage> snapshot, long size)
        {
            Version = version;
            Snapshot = snapshot;
            Size = size;
        }
    }

    private readonly long _budgetBytes;
    private readonly long _maxFileBytes;
    private readonly ConcurrentDictionary<string, Entry> _entries = new();
    private long _accessCounter;
    private long _totalBytes;

    internal ChatHistoryReadCache(int budgetMiB, int maxFileMiB)
    {
        _budgetBytes = (long)budgetMiB * 1024 * 1024;
        _maxFileBytes = (long)maxFileMiB * 1024 * 1024;
    }

    internal bool Disabled => _budgetBytes <= 0;

    // Для тестов: наблюдаемый размер (в проде не читается)
    internal int Count => _entries.Count;

    // Снимок по ключу (csid, версия): hit только при точном совпадении версии.
    internal bool TryGet(string csid, HistoryFileVersion version, out IReadOnlyList<StoredMessage> snapshot)
    {
        snapshot = [];
        if (_entries.TryGetValue(csid, out var entry) && entry.Version == version)
        {
            // Hit — touch для LRU: активно читаемый чат держится, забытый уходит первым.
            entry.LastAccess = Interlocked.Increment(ref _accessCounter);
            snapshot = entry.Snapshot;
            return true;
        }
        return false;
    }

    // Публикация свежего снимка и его выдача вызывающему: read-only путь всегда отдаёт
    // разделяемый неизменяемый список — даже при первом чтении, мутабельный список
    // не выходит из кэша наружу. Файл за порогом и снимок больше всего бюджета —
    // не кэшируются: вызывающий получает то, что прочитал (он не разделяется ни с кем).
    internal IReadOnlyList<StoredMessage> PutAndSnapshot(string csid, HistoryFileVersion version, List<StoredMessage> messages)
    {
        if (Disabled || version.Length > _maxFileBytes) return messages;
        // Размер снимка — длина его файла на диске: тот же JSON, что мы только что прочитали.
        // Прежняя оценка пересериализовала всю историю на каждом холодном промахе — ровно та
        // работа, от которой чтение и уходило в кэш (хвост H3, ревью ee5a5d2f №2).
        var size = version.Length;
        if (size > _budgetBytes) return messages;
        if (_entries.TryGetValue(csid, out var old)) Interlocked.Add(ref _totalBytes, -old.Size);
        // Разделяемый снимок: мутабельный список читателя в кэш не входит —
        // писатель, мутирующий историю, обязан идти через LoadAsync.
        var entry = new Entry(version, messages.AsReadOnly(), size)
        {
            LastAccess = Interlocked.Increment(ref _accessCounter),
        };
        _entries[csid] = entry;
        Interlocked.Add(ref _totalBytes, size);
        TrimIfOverBudget();
        return entry.Snapshot;
    }

    // Сегментная запись того же LRU (C2): hit только при совпадении версии источника
    // поколения, из которого сегмент разобран. Размер — длина сегмента на диске (тот же
    // учёт, что у монолитного снимка), бюджет и вытеснение — общие с ним.
    internal bool TryGetSegment(string csid, HistoryFileVersion version, string segmentFile,
        out IReadOnlyList<StoredMessage> messages)
    {
        messages = [];
        if (_entries.TryGetValue(SegmentKey(csid, segmentFile), out var entry) && entry.Version == version)
        {
            entry.LastAccess = Interlocked.Increment(ref _accessCounter);
            messages = entry.Snapshot;
            return true;
        }
        return false;
    }

    // Публикация разобранного сегмента и его выдача: тот же разделяемый неизменяемый
    // снимок, что у PutAndSnapshot. Бюджет 0 или сегмент больше всего бюджета — не
    // кэшируются: вызывающий получает то, что разобрал.
    internal IReadOnlyList<StoredMessage> PutSegment(string csid, HistoryFileVersion version,
        string segmentFile, List<StoredMessage> messages, long segmentBytes)
    {
        if (Disabled || segmentBytes > _budgetBytes) return messages;
        var key = SegmentKey(csid, segmentFile);
        if (_entries.TryGetValue(key, out var old)) Interlocked.Add(ref _totalBytes, -old.Size);
        var entry = new Entry(version, messages.AsReadOnly(), segmentBytes)
        {
            LastAccess = Interlocked.Increment(ref _accessCounter),
        };
        _entries[key] = entry;
        Interlocked.Add(ref _totalBytes, segmentBytes);
        TrimIfOverBudget();
        return entry.Snapshot;
    }

    // csid валидирован SessionIdGuard (без «.») — составной ключ однозначен с монолитным.
    private static string SegmentKey(string csid, string segmentFile) => csid + "." + segmentFile;

    // Запись/удаление истории инвалидирует ключ прямо: проверка версии до/после ловит
    // гонку чтения, но не запись, случившуюся после публикации снимка. Снимается и всё,
    // что написано по этому ключу сегментным кэшем: без этого записи прежней версии
    // отвечали бы stale-хитом при возврате mtime (тот же случай, что монолитный
    // ReadCache_SaveSameLengthSameMtime_InvalidateWins — на сегментах его держит префикс).
    internal void Invalidate(string csid)
    {
        if (_entries.TryRemove(csid, out var removed)) Interlocked.Add(ref _totalBytes, -removed.Size);
        var prefix = csid + ".";
        foreach (var key in _entries.Keys)
            if (key.StartsWith(prefix, StringComparison.Ordinal) &&
                _entries.TryRemove(key, out var seg)) Interlocked.Add(ref _totalBytes, -seg.Size);
    }

    private void TrimIfOverBudget()
    {
        if (Volatile.Read(ref _totalBytes) <= _budgetBytes) return;
        var target = _budgetBytes / 2;
        var snapshot = _entries.ToArray();
        Array.Sort(snapshot, (a, b) => a.Value.LastAccess.CompareTo(b.Value.LastAccess));
        foreach (var kv in snapshot)
        {
            if (Volatile.Read(ref _totalBytes) <= target) break;
            if (_entries.TryRemove(kv.Key, out var removed)) Interlocked.Add(ref _totalBytes, -removed.Size);
        }
    }
}
