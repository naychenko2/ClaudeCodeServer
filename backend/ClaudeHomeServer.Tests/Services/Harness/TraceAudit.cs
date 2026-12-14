using System.Text;
using System.Text.RegularExpressions;

namespace ClaudeHomeServer.Tests.Services.Harness;

// Итог аудита трассы strace -yy: контрольное событие (соединение с шлюзом на loopback),
// число внешних попыток и установленных соединений, цели (включая неразобранные).
public sealed record NetworkAudit(bool ControlSeen, int ExternalAttempts,
    int ExternalConnections, IReadOnlyList<string> ExternalTargets);

// ЕДИНСТВЕННЫЙ разбор адресов из трассы strace -yy (D8-H6E). Им пользуются обе стороны:
//   • живой дым — HarnessLiveStandTests (TraceAudit.Audit);
//   • shell-гейт — scripts/harness-live-stand.sh через CLI scripts/harness-trace-audit,
//     который компилирует этот же файл. Своей grep/sed-логики в shell больше нет: прошлые
//     правки латали её построчно, и каждый раз находился следующий класс строк (смешанный
//     sendmmsg, payload writev, вид аннотации UNIX-STREAM) — см. вердикт C-D7-H6E.
//
// Семантика (одна на обе стороны):
//   • берутся ВСЕ адреса строки — в sendmmsg их несколько;
//   • аргументы разбираются по СТРУКТУРЕ вызова (скобки и строковые литералы), а не по
//     кавычке: payload write/writev/sendmsg не участвует в поиске адресов и семейства;
//   • unix (`UNIX:`, `UNIX-STREAM:`, `UNIX:/path`) и netlink распознаются по семейству из
//     аннотации fd, а не по подстроке;
//   • неизвестное семейство или адрес — fail-closed с внятной целью, а не пропуск.
public static class TraceAudit
{
    //Вызов — только в НАЧАЛЕ строки (`pid syscall(` или `[pid N] syscall(`): подстрочный
    // поиск ловил payload write-в-файл, где записан текст чужого вызова (D7-H6E п.2).
    private static readonly Regex SyscallRe = new(
        @"^\s*(?:\[\s*pid\s+\d+\]\s*|\d+\s+)?(?<name>connect|sendto|sendmsg|sendmmsg|write|writev|sendfile)\(",
        RegexOptions.Compiled);

    // Аннотация fd -yy в НАЧАЛЕ аргументов (args[0]) — ровно там её печатает strace:
    //   3<TCP:[127.0.0.1:51000->93.184.216.34:443]>   — сеть, тело в скобках;
    //   4<UNIX-STREAM:[871226225->871226224]>          — unix stream, вид С ДЕФИСОМ;
    //   4<UNIX:/run/stand.sock>                        — старый формат unix без скобок;
    //   3<NETLINK:[ROUTE:2293538]>                     — netlink;
    //   13<pipe:[860516064]>                           — не сеть;
    //   1</tmp/file>                                   — файл, вида нет (не матчится).
    // Тело в скобках берём ЖАДНО до последней `]` перед `>`: у IPv6-аннотации адреса сами в
    // скобках — `TCPv6:[[::ffff:127.0.0.1]:47462->[::ffff:127.0.0.1]:40617]` (живая серверная
    // трасса). `[^\]]*` обрывался на первом `]` внутри адреса и давал ложный fail-closed.
    private static readonly Regex FdAnnotationRe = new(
        @"^(?<fd>\d+)<(?<kind>[A-Za-z][A-Za-z0-9_-]*):(?:\[(?<body>.*)\]|(?<path>/[^>]*))>$",
        RegexOptions.Compiled);

    // Адрес из sockaddr connect/sendto/sendmsg/sendmmsg. В payload те же символы экранированы
    // (\"), поэтому шаблон с настоящей кавычкой payload не матчит. В sendmmsg sockaddr'ов
    // несколько — читаем ВСЕ (D7-H6E п.1), иначе внешние адреса после первого пропускались.
    private static readonly Regex SockaddrAddressRe = new(
        "inet_addr\\(\"(?<ip>[^\"]*)\"\\)|inet_pton\\(AF_INET6, \"(?<ip>[^\"]*)\"",
        RegexOptions.Compiled);

    private static readonly Regex SockaddrFamilyRe = new("sa_family=(?<fam>AF_[A-Za-z0-9]+)",
        RegexOptions.Compiled);

    private static readonly Regex SockaddrPortRe = new("htons\\((?<port>\\d+)\\)", RegexOptions.Compiled);

    // Полнота аудита (C-H6E п.10): попытка и установленное соединение считаются ОТДЕЛЬНО;
    // sendto/sendmsg/sendmmsg — попытки и никогда не соединение (UDP); write/writev/sendfile
    // разбираются по адресу сокета из -yy; неразобранный адрес закрывает допуск (fail-closed);
    // unix/netlink отсеиваются по семейству; несколько логов — клиент и сервер стенда.
    public static NetworkAudit Audit(IReadOnlyList<string> traceLogs, int gatewayPort)
    {
        var control = false;
        var externalAttempts = 0;
        var externalConnections = 0;
        var targets = new List<string>();

        void Add(string ip, int port, bool connect, bool succeeded)
        {
            if (IsLoopback(ip))
            {
                if (connect && port == gatewayPort) control = true;
                return;
            }
            externalAttempts++;
            if (connect && succeeded) externalConnections++;
            targets.Add($"{ip}:{port}");
        }

        foreach (var log in traceLogs.Where(File.Exists))
        {
            foreach (var line in File.ReadLines(log))
            {
                // Вызов — по началу строки, а не по подстроке: payload может нести `connect(`.
                var call = SyscallRe.Match(line);
                if (!call.Success) continue;
                var name = call.Groups["name"].Value;
                var (args, _) = SplitArguments(line, call.Index + call.Length);
                if (args.Count == 0) continue;

                var annotation = ParseAnnotation(args[0]);
                var family = annotation?.Kind ?? FamilyFromSockaddr(args);
                // unix/netlink/pipe/файл — локальный IPC или ядро, а не внешняя сеть. Раньше
                // «AF_UNIX» не ловил аннотацию N<UNIX:/…>, а вид UNIX-STREAM вообще не матчился
                // регуляркой — безобидный трафик уходил в fail-closed (блокер C-D7-H6E п.3).
                if (IsNonNetworkFamily(family)) continue;

                var isConnect = name == "connect";
                var isSend = name is "sendto" or "sendmsg" or "sendmmsg";
                if (isConnect || isSend)
                {
                    // (а) sockaddr: адресов может быть несколько (sendmmsg) — берём каждый со
                    // своим портом из ТОГО ЖЕ блока `{…}`, а не первый в строке (D7-H6E п.1).
                    var handled = false;
                    var arguments = string.Join(",", args.Skip(1));
                    foreach (Match addr in SockaddrAddressRe.Matches(arguments))
                    {
                        var ip = addr.Groups["ip"].Value;
                        if (string.IsNullOrWhiteSpace(ip)) continue; // inet_addr("") — не разобрали
                        Add(ip, PortInEnclosingSockaddr(arguments, addr.Index), isConnect, Succeeded(line));
                        handled = true;
                    }
                    if (handled) continue;

                    // (б) sendto/sendmsg по УЖЕ соединённому сокету передаёт NULL вместо sockaddr —
                    // адрес берётся из аннотации -yy (13<TCP:[…->ip:port]>), это не «не разобрали».
                    var peers = PeersFromAnnotation(annotation);
                    if (peers.Count > 0)
                    {
                        foreach (var (ip, port) in peers) Add(ip, port, isConnect, Succeeded(line));
                        continue;
                    }
                    // Сетевой вызов без адреса ни в sockaddr, ни в аннотации — «не увидели» ≠ «не было»:
                    // fail-closed, а не пропуск. Неизвестное семейство называется прямо.
                    externalAttempts++;
                    targets.Add((annotation is { Kind: { } kind } && !IsNetworkKind(kind)
                            ? $"неразобранное семейство {kind}: "
                            : "неразобранный адрес: ") + Trim(line));
                }
                else
                {
                    // write/writev/sendfile: buf/iov_base — payload, адрес в нём не читается.
                    // Данные уходят только если у fd аннотация сетевого сокета с пиром.
                    var peers = PeersFromAnnotation(annotation);
                    if (peers.Count > 0)
                    {
                        foreach (var (ip, port) in peers) Add(ip, port, connect: false, succeeded: false);
                        continue;
                    }
                    // Неизвестный вид с парой в теле — «похоже на сокет, но не разобрали»:
                    // fail-closed. Файл/pipe/несоединённый сокет (без стрелки) — не сеть.
                    if (annotation is { Kind: { } unknown, Body: { } body } &&
                        !IsNetworkKind(unknown) && body.Contains("->", StringComparison.Ordinal))
                    {
                        externalAttempts++;
                        targets.Add($"неразобранное семейство {unknown}: " + Trim(line));
                    }
                }
            }
        }
        return new NetworkAudit(control, externalAttempts, externalConnections, targets.Distinct().ToArray());
    }

    private sealed record FdAnnotation(string Kind, string? Body);

    // Аннотация fd из args[0]. Файл (`1</tmp/x>`) вида не имеет — null: это не сокет.
    private static FdAnnotation? ParseAnnotation(string fdArgument)
    {
        var m = FdAnnotationRe.Match(fdArgument.Trim());
        if (!m.Success) return null;
        return new FdAnnotation(m.Groups["kind"].Value,
            m.Groups["body"].Success ? m.Groups["body"].Value : null);
    }

    // Семейство — из структурного sockaddr (`sa_family=AF_…`) вне строковых литералов:
    // текст payload в кавычках (там бывает `{sa_family=AF_INET…}`) семейством не считается.
    private static string? FamilyFromSockaddr(IReadOnlyList<string> args)
    {
        var m = SockaddrFamilyRe.Match(MaskStringLiterals(string.Join(",", args.Skip(1))));
        return m.Success ? m.Groups["fam"].Value : null;
    }

    // Локальный IPC и ядро — не внешняя сеть: AF_UNIX/UNIX (в т.ч. UNIX-STREAM и старый
    // UNIX:/path), AF_NETLINK/NETLINK, pipe/fifo/tty/файл. Остальные AF_* остаются под
    // fail-closed — «не увидели» по-прежнему не равно «не было».
    internal static bool IsNonNetworkFamily(string? family)
    {
        if (string.IsNullOrEmpty(family)) return false;
        var f = family.ToUpperInvariant();
        return f is "AF_UNIX" or "AF_NETLINK" or "UNIX" or "NETLINK" or "PIPE" or "FIFO"
            or "TTY" or "PTY" or "FILE" or "MEMFD"
            || f.StartsWith("UNIX-", StringComparison.Ordinal);
    }

    // Виды аннотации, для которых strace -yy печатает адреса в теле. Всё прочее неизвестное
    // в сетевом вызове — fail-closed с именем семейства.
    private static bool IsNetworkKind(string kind) => kind.ToUpperInvariant() is
        "TCP" or "TCPV6" or "UDP" or "UDPV6" or "SCTP" or "SCTPV6" or "DCCP" or "RAW" or "VSOCK";

    private static bool Succeeded(string line) =>
        line.TrimEnd().EndsWith("= 0", StringComparison.Ordinal);

    // Порт адреса — из ЕГО sockaddr `{…}`: в sendmmsg блоков несколько, первый htons строки
    // принадлежал бы чужому адресу. Нет блока — 0 (адрес остаётся внешним, порт неизвестен).
    private static int PortInEnclosingSockaddr(string arguments, int addressIndex)
    {
        var start = Math.Clamp(addressIndex, 0, Math.Max(arguments.Length - 1, 0));
        var open = arguments.LastIndexOf('{', start);
        var close = open >= 0 ? arguments.IndexOf('}', start) : -1;
        var block = open >= 0 && close > open ? arguments[open..(close + 1)] : arguments;
        var m = SockaddrPortRe.Match(block);
        return m.Success && int.TryParse(m.Groups["port"].Value, out var port) ? port : 0;
    }

    // Адреса из аннотации fd -yy: тело `local:port->peer:port`, несколько — через запятую.
    // Берём только адрес ПОСЛЕ последней стрелки каждого сегмента.
    private static List<(string Ip, int Port)> PeersFromAnnotation(FdAnnotation? annotation)
    {
        var peers = new List<(string, int)>();
        if (annotation?.Body is not { } body) return peers;
        foreach (var part in body.Split(','))
        {
            var arrow = part.LastIndexOf("->", StringComparison.Ordinal);
            if (arrow < 0) continue;
            var peer = part[(arrow + 2)..].Trim();
            if (peer.Length == 0) continue;
            string ip;
            int port;
            if (peer.StartsWith('['))
            {
                var close = peer.LastIndexOf(']');
                if (close <= 1) continue;
                ip = peer[1..close];
                if (!int.TryParse(peer[(close + 1)..].TrimStart(':'), out port)) port = 0;
            }
            else
            {
                var colon = peer.LastIndexOf(':');
                if (colon <= 0) continue;
                ip = peer[..colon];
                if (!int.TryParse(peer[(colon + 1)..], out port)) port = 0;
            }
            peers.Add((ip, port));
        }
        return peers;
    }

    private static bool IsLoopback(string ip) =>
        ip.StartsWith("127.", StringComparison.Ordinal) || ip is "::1" or "::ffff:127.0.0.1" ||
        ip.StartsWith("::ffff:127.", StringComparison.Ordinal) ||
        ip.StartsWith("::ffff:7f", StringComparison.OrdinalIgnoreCase);

    // Аргументы вызова по верхнему уровню: запятые внутри скобок `()[]{}` и строковых
    // литералов не разделяют. Payload остаётся в своём аргументе и в поиске адресов не
    // участвует; строки с escape'ами (`\"`, `\n`) разбираются как один литерал.
    internal static (IReadOnlyList<string> Args, string Tail) SplitArguments(string line, int start)
    {
        var args = new List<string>();
        var current = new StringBuilder();
        var depth = 1; // уже внутри `(` самого вызова
        var inString = false;
        for (var i = start; i < line.Length; i++)
        {
            var c = line[i];
            if (inString)
            {
                current.Append(c);
                if (c == '\\' && i + 1 < line.Length)
                {
                    current.Append(line[++i]);
                    continue;
                }
                if (c == '"') inString = false;
                continue;
            }
            switch (c)
            {
                case '"':
                    inString = true;
                    current.Append(c);
                    continue;
                case '(' or '[' or '{':
                    depth++;
                    current.Append(c);
                    continue;
                case ')' when depth == 1:
                    args.Add(current.ToString().Trim());
                    return (args, line[(i + 1)..]);
                case ')' or ']' or '}':
                    depth--;
                    current.Append(c);
                    continue;
                case ',' when depth == 1:
                    args.Add(current.ToString().Trim());
                    current.Clear();
                    continue;
                default:
                    current.Append(c);
                    continue;
            }
        }
        // Строка оборвана strace (SIGKILL посреди вызова) — разбираем то, что есть.
        args.Add(current.ToString().Trim());
        return (args, "");
    }

    // Заменяет содержимое строковых литералов пробелами, оставляя длину и кавычки: так
    // `sa_family=AF_…` ищется только в структурном sockaddr, а не в тексте payload.
    internal static string MaskStringLiterals(string text)
    {
        var chars = text.ToCharArray();
        var inString = false;
        for (var i = 0; i < chars.Length; i++)
        {
            var c = chars[i];
            if (inString)
            {
                if (c == '\\' && i + 1 < chars.Length)
                {
                    chars[i] = ' ';
                    chars[i + 1] = ' ';
                    i++;
                    continue;
                }
                if (c == '"') inString = false;
                else chars[i] = ' ';
                continue;
            }
            if (c == '"') inString = true;
        }
        return new string(chars);
    }

    private static string Trim(string line) => line.Length <= 160 ? line.Trim() : line[..160].Trim() + "…";
}
