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
// PrefixFingerprintCache). Файл больше порога в кэш не помещается до шага S3
// (сегментация >20 МиБ) — единичная гигантская история не должна съедать весь бюджет.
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

    // Запись/удаление истории инвалидирует ключ прямо: проверка версии до/после ловит
    // гонку чтения, но не запись, случившуюся после публикации снимка.
    internal void Invalidate(string csid)
    {
        if (_entries.TryRemove(csid, out var removed)) Interlocked.Add(ref _totalBytes, -removed.Size);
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
