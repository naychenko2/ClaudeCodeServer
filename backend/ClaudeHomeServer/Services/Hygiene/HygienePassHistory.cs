using System.Collections.Concurrent;
using System.Text.Json;

namespace ClaudeHomeServer.Services.Hygiene;

// Строки разбивки записи прохода. Отдельные записи (не вложенные в HygienePassRecord):
// список параметров первичного конструктора record не видит его собственные вложенные типы.

// Ошибка проекта в записи прохода: список деревьев не получен — проект помечен, скан продолжен
public sealed record HygienePassError(string ProjectId, string ProjectName, string Message);

// Категория в записи прохода: число объектов и объём (из последнего снимка инвентаря)
public sealed record HygienePassCategoryCount(int Id, string Name, int Count, long Bytes);

// Проект в записи прохода: сколько деревьев просмотрено; Error — текст ошибки проекта
public sealed record HygienePassProjectCount(string ProjectId, string ProjectName, int Scanned, string? Error);

// Запись одного прохода для журнала data/hygiene/passes.jsonl: по одной структурной строке
// на проход — триггер, режим, разбивка по проектам и категориям, освобождено, прерван/нет,
// ошибки проектов. Форма счётчиков — по PassReport ночного прохода (HygieneService).
public sealed record HygienePassRecord(
    DateTime AtUtc,
    string Trigger,
    string Mode,
    int Scanned,
    int Cleaned,
    int Removed,
    int Skipped,
    long FreedBytes,
    int TmpRemoved,
    int TmpFailed,
    string? Aborted,
    IReadOnlyList<HygienePassError>? Errors,
    IReadOnlyList<HygienePassCategoryCount>? Categories,
    IReadOnlyList<HygienePassProjectCount>? Projects)
{
}

// История проходов: append одной структурной записи на проход, хранение 180 дней.
// Файл маленький (записи по числу проходов в сутки), поэтому вытеснение старых записей —
// полная перезапись отфильтрованного содержимого через temp + rename: читатель истории
// (S4) никогда не видит полуписанного файла. Битые строки при чтении пропускаются.
public sealed class HygienePassHistory
{
    public const int RetentionDays = 180;

    private static readonly JsonSerializerOptions JsonOptions = new();

    // Локи по ПОЛНОМУ пути файла (S14), не по экземпляру HygienePassHistory: ночной/дневной
    // проход и ручная чистка (REST-поток) приходят из разных потоков, а Append —
    // read-modify-write: без лока один проход затирает запись другого.
    private static readonly ConcurrentDictionary<string, object> PathLocks = new(StringComparer.Ordinal);

    // Шов тестов (S14): вызывается под локом между чтением существующих записей и записью
    // файла — детерминированный тест гонки параллельных Append.
    internal Action? BeforeWriteHook { get; set; }

    public void Append(HygienePassRecord record, string path)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

        var gate = PathLocks.GetOrAdd(Path.GetFullPath(path), _ => new object());
        lock (gate)
        {
            var cutoff = DateTime.UtcNow.AddDays(-RetentionDays);
            var entries = ReadEntries(path).Where(e => e.AtUtc >= cutoff).ToList();
            BeforeWriteHook?.Invoke();
            entries.Add(record);

            var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllLines(temp, entries.Select(e => JsonSerializer.Serialize(e, JsonOptions)));
                File.Move(temp, path, overwrite: true);
            }
            catch (Exception)
            {
                try { File.Delete(temp); } catch (Exception) { /* нечего чистить */ }
                throw;
            }
        }
    }

    /// <summary>Записи за последние <paramref name="days"/> дней (старше — не отдаются).</summary>
    public IReadOnlyList<HygienePassRecord> Load(string path, int days)
    {
        var cutoff = DateTime.UtcNow.AddDays(-days);
        return ReadEntries(path).Where(e => e.AtUtc >= cutoff).ToList();
    }

    private static List<HygienePassRecord> ReadEntries(string path)
    {
        var result = new List<HygienePassRecord>();
        try
        {
            if (!File.Exists(path)) return result;
            foreach (var line in File.ReadLines(path))
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                try
                {
                    var parsed = JsonSerializer.Deserialize<HygienePassRecord>(line);
                    if (parsed is not null) result.Add(parsed);
                }
                catch (Exception) { /* битая строка — пропускаем */ }
            }
        }
        catch (Exception) { /* файл недоступен — история пуста */ }
        return result.Where(e => e is not null).Select(e => e!).ToList();
    }
}