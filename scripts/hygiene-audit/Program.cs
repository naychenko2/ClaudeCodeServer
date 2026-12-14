using System.Text.Json;
using ClaudeHomeServer.Services.Hygiene;

if (args.Length != 2 || !Path.IsPathFullyQualified(args[1]))
{
    Console.Error.WriteLine("HygieneAudit <inventory.json> <абсолютный каталог рабочих деревьев>");
    return 2;
}
var parent = Path.TrimEndingDirectorySeparator(Path.GetFullPath(args[1]));
using var input = File.OpenRead(args[0]);
using var json = JsonDocument.Parse(input);
var snapshot = json.RootElement;
if (snapshot.GetProperty("ScanState").GetString() != "done") return 2;
var sample = snapshot.GetProperty("Projects").EnumerateArray()
    .SelectMany(p => p.GetProperty("Trees").EnumerateArray())
    .Where(t => !t.GetProperty("IsPrimary").GetBoolean())
    .Select(t => new { Path = t.GetProperty("Path").GetString()!, Size = t.GetProperty("SizeBytes").GetInt64(),
        Decision = t.GetProperty("Decision").GetString(), Reason = t.GetProperty("Reason").GetString() })
    .Where(t => Path.GetDirectoryName(t.Path) == parent)
    .OrderByDescending(t => t.Size).ThenBy(t => t.Path, StringComparer.Ordinal)
    .DistinctBy(t => t.Path).Take(NestedBuildAudit.SampleSize);
var audit = new NestedBuildAudit();
var rows = sample.Select(t => new { t.Path, t.Decision, t.Reason, Audit = audit.Measure(t.Path, CancellationToken.None) }).ToArray();
Console.WriteLine(JsonSerializer.Serialize(new { ScannedAt = snapshot.GetProperty("ScannedAt"), ReadOnly = true, Rows = rows }));
return rows.Length == 0 || rows.Any(r => r.Audit.Error != null) ? 1 : 0;
