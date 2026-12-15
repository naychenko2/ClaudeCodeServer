using ClaudeHomeServer.Tests.Services.Harness;

// CLI общего разбора адресов strace -yy (D8-H6E). Его вызывает scripts/harness-live-stand.sh:
// своей реализации разбора в shell нет — только вызов этого файла. Тот же код зовёт живой дым
// (HarnessLiveStandTests), поэтому фикстуры и семантика у обеих сторон одни.
//
// Использование: HarnessTraceAudit --trace <файл> [--trace <файл>] [--gateway-port <порт>]
// Коды возврата:
//   0 — трасса полна (маркер завершения strace на месте), внешних и неразобранных адресов нет;
//   1 — адреса есть (по строке на цель в stdout, в т.ч. «неразобранный адрес»);
//   2 — ошибка вызова, файл трассы не читается или трасса неполна (пустой файл/нет маркера
//       завершения — fail-closed, а не молчаливый PASS; D13-H6P-NET, гейт полноты).
var traces = new List<string>();
var gatewayPort = 18022;
for (var i = 0; i < args.Length; i++)
{
    switch (args[i])
    {
        case "--trace" when i + 1 < args.Length:
            traces.Add(args[++i]);
            break;
        case "--gateway-port" when i + 1 < args.Length && int.TryParse(args[i + 1], out var port):
            gatewayPort = port;
            i++;
            break;
        default:
            Console.Error.WriteLine($"HarnessTraceAudit: неизвестный аргумент «{args[i]}»");
            Console.Error.WriteLine("использование: HarnessTraceAudit --trace <файл> [--trace <файл>] [--gateway-port <порт>]");
            return 2;
    }
}
if (traces.Count == 0)
{
    Console.Error.WriteLine("HarnessTraceAudit: не задан --trace <файл>");
    return 2;
}
foreach (var path in traces)
{
    if (File.Exists(path)) continue;
    Console.Error.WriteLine($"HarnessTraceAudit: нет файла трассы {path}");
    return 2;
}

var audit = TraceAudit.Audit(traces, gatewayPort);
if (audit.TraceStatus != TraceCompleteness.Complete)
{
    Console.Error.WriteLine(
        $"HarnessTraceAudit: трасса неполна ({audit.TraceStatus}): пустой файл, нет маркера завершения strace или часть файлов недоступна");
    return 2;
}
if (audit.ExternalAttempts == 0 && audit.ExternalConnections == 0) return 0;
foreach (var target in audit.ExternalTargets) Console.WriteLine(target);
return 1;
