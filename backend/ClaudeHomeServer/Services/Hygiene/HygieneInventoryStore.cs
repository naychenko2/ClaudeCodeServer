using System.Text.Json;

namespace ClaudeHomeServer.Services.Hygiene;

// Чтение/запись снимка инвентаря: data/hygiene/inventory.json.
// Запись атомарная: temp-файл в том же каталоге + rename — читатель всегда видит целый JSON,
// полуписанного файла не бывает. Защита от устаревшей записи: снимок со scannedAt старше
// уже лежащего на диске НЕ затирает свежий (два параллельных скана — старый проигрывает).
public sealed class HygieneInventoryStore
{
    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true };

    // Повреждённый или отсутствующий файл — null (панель покажет «снимок ещё не собран»)
    public InventorySnapshot? Load(string path)
    {
        try
        {
            if (!File.Exists(path)) return null;
            return JsonSerializer.Deserialize<InventorySnapshot>(File.ReadAllText(path));
        }
        catch (Exception) { return null; }
    }

    /// <summary>true — снимок записан; false — на диске свежее (или запись не удалась).</summary>
    public bool Save(InventorySnapshot snapshot, string path)
    {
        var existing = Load(path);
        if (existing is not null && existing.ScannedAt > snapshot.ScannedAt) return false;

        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temp, JsonSerializer.Serialize(snapshot, JsonOptions));
            File.Move(temp, path, overwrite: true);
            return true;
        }
        catch (Exception)
        {
            try { File.Delete(temp); } catch (Exception) { /* нечего чистить */ }
            return false;
        }
    }
}