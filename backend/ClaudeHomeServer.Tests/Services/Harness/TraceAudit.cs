using System.Text;
using System.Text.RegularExpressions;

namespace ClaudeHomeServer.Tests.Services.Harness;

// Одна внешняя попытка из трассы: цель для публикации (разобранный ip:port или fail-closed
// обрезок) и сырая строка strace (только у fail-closed — для отдельного артефакта, D13-H6P-NET).
public sealed record NetworkAttempt(string Target, string? RawLine);

// Итог аудита трассы strace -yy: контрольное событие (соединение с шлюзом на loopback),
// число внешних попыток и установленных соединений, РАЗЛИЧЁННЫЕ цели для destinations,
// полнота трассы и поопытный список (каждая попытка в порядке строк, без склейки — D13).
public sealed record NetworkAudit(bool ControlSeen, int ExternalAttempts,
    int ExternalConnections, IReadOnlyList<string> ExternalTargets,
    TraceCompleteness TraceStatus = TraceCompleteness.Complete,
    IReadOnlyList<NetworkAttempt>? Attempts = null);

// Полнота трассы (D12-H6P-NET): трасса измерена, только если файл непуст и strace успел
// дописать итоговый маркер выхода. Пустой файл — отказ strace-attach, не «ноль событий»;
// оборванная трасса (SIGKILL strace, потерян буфер) — неизмеренное, а не «внешних нет».
public enum TraceCompleteness
{
    Complete,
    Incomplete,
    Missing,
}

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

    // Итоговая строка strace: `+++ exited with N +++` (или `+++ killed by SIG… +++`, если
    // завершился трассируемый процесс, а не сам strace). С -f перед маркером печатается pid.
    private static readonly Regex CompletionMarkerRe = new(
        @"^\s*(?:\[\s*pid\s+\d+\]\s*|\d+\s+)?\+\+\+ (?:exited with -?\d+|killed by SIG[A-Z0-9]+) \+\+\+\s*$",
        RegexOptions.Compiled);

    // Успешный результат вызова strace: `= 0` (с флагом -T дописывается `<время>`).
    // Прежний EndsWith("= 0") ломался на -T и на переводе строки.
    private static readonly Regex SucceededRe = new(
        @"=\s*0(?:\s*<[^>]*>)?\s*$", RegexOptions.Compiled);

    // Явный отказ connect в строке (`= -1 ECONNREFUSED` и т.п.): не контрольное событие.
    // EINPROGRESS/EAGAIN/EWOULDBLOCK/EALREADY — неблокирующий connect в процессе или повтор
    // уже идущего соединения, а не отказ (D13-H6P-NET minor 4); `<unfinished ...>` —
    // результат на строке resumed (живая трасса CLI — именно такой connect).
    private static readonly Regex FailedConnectRe = new(
        @"=\s*-1\s+(?!EINPROGRESS\b|EAGAIN\b|EWOULDBLOCK\b|EALREADY\b)E[A-Z0-9]+",
        RegexOptions.Compiled);

    // Первая половина неблокирующего connect: strace печатает `<unfinished ...>` и результат
    // отдельной строкой `<... connect resumed>` (D13-H6P-NET, блокер 2).
    private static readonly Regex UnfinishedRe = new(@"<unfinished \.\.\.>\s*$",
        RegexOptions.Compiled);

    // Продолжение connect: результат (`= -1 ECONNREFUSED` / `= 0` / `= -1 EINPROGRESS`) решает,
    // встал ли контроль. Префикс — та же форма pid, что у строки вызова.
    private static readonly Regex ResumedConnectRe = new(
        @"^\s*(?:\[\s*pid\s+(?<pid>\d+)\]\s*|(?<pid>\d+)\s+)?<\.\.\. connect resumed>",
        RegexOptions.Compiled);

    // pid в начале строки strace (`pid ...`, `[pid N] ...`); нет pid — пустая строка.
    private static readonly Regex LinePidRe = new(
        @"^\s*(?:\[\s*pid\s+(?<pid>\d+)\]\s*|(?<pid>\d+)\s+)?", RegexOptions.Compiled);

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

    /// <summary>Префиксы fail-closed целей в <see cref="NetworkAudit.ExternalTargets"/>: такие
    /// цели — сырые обрезки строк strace с payload и в публикуемую строку не идут (D12-H6P-NET).
    /// </summary>
    public const string UnparsedAddressPrefix = "неразобранный адрес: ";
    public const string UnparsedFamilyPrefix = "неразобранное семейство ";

    /// <summary>Fail-closed цель (сырая строка strace), а не разобранный адрес `ip:port`.</summary>
    public static bool IsFailClosedTarget(string target) =>
        target.StartsWith(UnparsedAddressPrefix, StringComparison.Ordinal)
        || target.StartsWith(UnparsedFamilyPrefix, StringComparison.Ordinal);

    /// <summary>Есть ли в тексте трассы итоговый маркер завершения strace. Файл с одними
    /// пробелами/пустой — не трасса. Маркер ищется в последней непустой строке: strace
    /// дописывает его последним при штатном завершении и сбрасывает буфер.</summary>
    public static bool IsCompleteTrace(string? traceText)
    {
        if (string.IsNullOrWhiteSpace(traceText)) return false;
        var lines = SplitLines(traceText);
        for (var i = lines.Count - 1; i >= 0; i--)
        {
            if (string.IsNullOrWhiteSpace(lines[i])) continue;
            return CompletionMarkerRe.IsMatch(lines[i]);
        }
        return false;
    }

    /// <summary>Чтение файла трассы один раз: полнота и разбор идут по одному снимку (без
    /// TOCTOU File.Exists→ReadLines). Нет файла — Missing; пустой, без маркера или
    /// нечитаемый (IO-ошибка) — Incomplete; иначе Complete и текст в text.</summary>
    public static TraceCompleteness TryReadTrace(string path, out string text)
    {
        text = "";
        try
        {
            if (!File.Exists(path)) return TraceCompleteness.Missing;
            text = File.ReadAllText(path);
            return IsCompleteTrace(text) ? TraceCompleteness.Complete : TraceCompleteness.Incomplete;
        }
        catch (FileNotFoundException)
        {
            return TraceCompleteness.Missing;
        }
        catch (DirectoryNotFoundException)
        {
            return TraceCompleteness.Missing;
        }
        catch (IOException)
        {
            return TraceCompleteness.Incomplete; // прочитать не удалось — неизмеренное
        }
        catch (UnauthorizedAccessException)
        {
            return TraceCompleteness.Incomplete;
        }
    }

    /// <summary>Строки текста трассы: переводы строк только <c>\r\n</c> и <c>\n</c> (одиночный
    /// <c>\r</c> внутри payload остаётся в строке); пустые не нужны (D13-H6P-NET minor 11).</summary>
    public static IReadOnlyList<string> SplitLines(string text) =>
        text.Replace("\r\n", "\n", StringComparison.Ordinal)
            .Split('\n', StringSplitOptions.RemoveEmptyEntries);

    /// <summary>Аудит файлов трасс с гейтом полноты (D13-H6P-NET, minor 7): тот же этап, что у
    /// драйвера H6P, — пустой/оборванный/нечитаемый файл даёт TraceStatus=Incomplete и пустой
    /// аудит (не «внешних нет»); отсутствующий файл без единого читаемого — Missing; смесь
    /// complete+missing — Incomplete (одна сторона трассы отсутствует).</summary>
    public static NetworkAudit Audit(IReadOnlyList<string> traceLogs, int gatewayPort)
    {
        var lines = new List<string>();
        var anyIncomplete = false;
        var completeCount = 0;
        var missingCount = 0;
        foreach (var log in traceLogs)
        {
            var state = TryReadTrace(log, out var text);
            if (state == TraceCompleteness.Complete)
            {
                completeCount++;
                lines.AddRange(SplitLines(text));
                continue;
            }
            if (state == TraceCompleteness.Incomplete) anyIncomplete = true;
            else missingCount++;
        }
        if (anyIncomplete)
            return new NetworkAudit(false, 0, 0, [], TraceCompleteness.Incomplete);
        if (missingCount > 0)
        {
            // Смесь complete+missing — тоже неизмеренное: одна сторона трассы отсутствует.
            var status = completeCount > 0 ? TraceCompleteness.Incomplete : TraceCompleteness.Missing;
            return new NetworkAudit(false, 0, 0, [], status);
        }
        return AuditLines(lines, gatewayPort);
    }

    // Полнота аудита (C-H6E п.10): попытка и установленное соединение считаются ОТДЕЛЬНО;
    // sendto/sendmsg/sendmmsg — попытки и никогда не соединение (UDP); write/writev/sendfile
    // разбираются по адресу сокета из -yy; неразобранный адрес закрывает допуск (fail-closed);
    // unix/netlink отсеиваются по семейству; несколько логов — клиент и сервер стенда.
    /// <summary>Аудит уже прочитанных строк трасс — ядро разбора (общее для файлов и
    /// однократного чтения драйвером H6P).</summary>
    public static NetworkAudit AuditLines(IEnumerable<string> traceLines, int gatewayPort)
    {
        var control = false;
        var externalAttempts = 0;
        var externalConnections = 0;
        var targets = new List<string>();
        var attempts = new List<NetworkAttempt>();
        // Неблокирующий connect на шлюз — контроль решается по ИТОГУ: первая строка
        // `<unfinished ...>` ещё не говорит да/нет, отказ приходит на строке resumed
        // (D13-H6P-NET, блокер 2). Отказ на resumed помечает попытку отвергнутой.
        var pendingControls = new List<(string Pid, bool Refused)>();
        var pendingByPid = new Dictionary<string, Queue<int>>(StringComparer.Ordinal);

        // port — null: порт не разобран (отличается от буквального 0 в строке цели, C8).
        void Add(string ip, int? port, bool connect, bool succeeded, bool connectFailed,
            bool unfinished = false, string pid = "")
        {
            if (IsLoopback(ip))
            {
                if (connect && port == gatewayPort && !connectFailed)
                {
                    if (unfinished)
                    {
                        pendingControls.Add((pid, false));
                        if (!pendingByPid.TryGetValue(pid, out var queue))
                            pendingByPid[pid] = queue = new Queue<int>();
                        queue.Enqueue(pendingControls.Count - 1);
                    }
                    else
                    {
                        control = true;
                    }
                }
                return;
            }
            externalAttempts++;
            if (connect && succeeded) externalConnections++;
            var target = port is { } p ? $"{ip}:{p}" : $"{ip}:?";
            targets.Add(target);
            attempts.Add(new NetworkAttempt(target, null));
        }

        void AddFailClosed(string prefix, string line)
        {
            externalAttempts++;
            var target = prefix + Trim(line);
            targets.Add(target);
            attempts.Add(new NetworkAttempt(target, line));
        }

        foreach (var line in traceLines)
        {
            // Строка resumed неблокирующего connect: её результат решает судьбу ожидающей
            // попытки контроля (явный отказ — контроль не встаёт).
            var resumed = ResumedConnectRe.Match(line);
            if (resumed.Success)
            {
                var resumedPid = resumed.Groups["pid"].Success ? resumed.Groups["pid"].Value : "";
                if (pendingByPid.TryGetValue(resumedPid, out var queue) && queue.Count > 0)
                {
                    var index = queue.Dequeue();
                    if (FailedConnectRe.IsMatch(line))
                        pendingControls[index] = (pendingControls[index].Pid, true);
                }
                continue;
            }

            // Вызов — по началу строки, а не по подстроке: payload может нести `connect(`.
            var call = SyscallRe.Match(line);
            if (!call.Success) continue;
            var name = call.Groups["name"].Value;
            var (args, _) = SplitArguments(line, call.Index + call.Length);
            if (args.Count == 0) continue;
            var connectFailed = FailedConnectRe.IsMatch(line);

            var annotation = ParseAnnotation(args[0]);
            var family = annotation?.Kind ?? FamilyFromSockaddr(args);
            // unix/netlink/pipe/файл — локальный IPC или ядро, а не внешняя сеть. Раньше
            // «AF_UNIX» не ловил аннотацию N<UNIX:/…>, а вид UNIX-STREAM вообще не матчился
            // регуляркой — безобидный трафик уходил в fail-closed (блокер C-D7-H6E п.3).
            if (IsNonNetworkFamily(family)) continue;

            var isConnect = name == "connect";
            var isSend = name is "sendto" or "sendmsg" or "sendmmsg";
            var unfinished = isConnect && UnfinishedRe.IsMatch(line);
            var linePid = LinePidRe.Match(line) is { Success: true } pidMatch &&
                          pidMatch.Groups["pid"].Success
                ? pidMatch.Groups["pid"].Value
                : "";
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
                    Add(ip, PortInEnclosingSockaddr(arguments, addr.Index), isConnect,
                        Succeeded(line), connectFailed, unfinished, linePid);
                    handled = true;
                }
                if (handled) continue;

                // (б) sendto/sendmsg по УЖЕ соединённому сокету передаёт NULL вместо sockaddr —
                // адрес берётся из аннотации -yy (13<TCP:[…->ip:port]>), это не «не разобрали».
                var peers = PeersFromAnnotation(annotation);
                if (peers.Count > 0)
                {
                    foreach (var (ip, port) in peers)
                        Add(ip, port, isConnect, Succeeded(line), connectFailed, unfinished, linePid);
                    continue;
                }
                // Сетевой вызов без адреса ни в sockaddr, ни в аннотации — «не увидели» ≠ «не было»:
                // fail-closed, а не пропуск. Неизвестное семейство называется прямо.
                AddFailClosed(annotation is { Kind: { } kind } && !IsNetworkKind(kind)
                        ? UnparsedFamilyPrefix + kind + ": "
                        : UnparsedAddressPrefix, line);
            }
            else
            {
                // write/writev/sendfile: buf/iov_base — payload, адрес в нём не читается.
                // Данные уходят только если у fd аннотация сетевого сокета с пиром.
                var peers = PeersFromAnnotation(annotation);
                if (peers.Count > 0)
                {
                    foreach (var (ip, port) in peers)
                        Add(ip, port, connect: false, succeeded: false, connectFailed: false);
                    continue;
                }
                // Неизвестный вид с парой в теле — «похоже на сокет, но не разобрали»:
                // fail-closed. Файл/pipe/несоединённый сокет (без стрелки) — не сеть.
                if (annotation is { Kind: { } unknown, Body: { } body } &&
                    !IsNetworkKind(unknown) && body.Contains("->", StringComparison.Ordinal))
                {
                    AddFailClosed(UnparsedFamilyPrefix + unknown + ": ", line);
                }
            }
        }
        if (pendingControls.Any(p => !p.Refused)) control = true;
        return new NetworkAudit(control, externalAttempts, externalConnections,
            targets.Distinct().ToArray(), TraceCompleteness.Complete, attempts);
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

    private static bool Succeeded(string line) => SucceededRe.IsMatch(line.TrimEnd());

    // Порт адреса — из ЕГО sockaddr `{…}`: в sendmmsg блоков несколько, первый htons строки
    // принадлежал бы чужому адресу. Нет блока или htons не разобран — null (порт неизвестен,
    // в цели «ip:?»), а не буквальный 0 (C8: «не разобран» ≠ порт 0).
    private static int? PortInEnclosingSockaddr(string arguments, int addressIndex)
    {
        var start = Math.Clamp(addressIndex, 0, Math.Max(arguments.Length - 1, 0));
        var open = arguments.LastIndexOf('{', start);
        var close = open >= 0 ? arguments.IndexOf('}', start) : -1;
        var block = open >= 0 && close > open ? arguments[open..(close + 1)] : arguments;
        var m = SockaddrPortRe.Match(block);
        return m.Success && int.TryParse(m.Groups["port"].Value, out var port) ? port : null;
    }

    // Адреса из аннотации fd -yy: тело `local:port->peer:port`, несколько — через запятую.
    // Берём только адрес ПОСЛЕ последней стрелки каждого сегмента. Порт не разобран —
    // null (цель «ip:?»), отличный от буквального порта 0 (C8).
    private static List<(string Ip, int? Port)> PeersFromAnnotation(FdAnnotation? annotation)
    {
        var peers = new List<(string, int?)>();
        if (annotation?.Body is not { } body) return peers;
        foreach (var part in body.Split(','))
        {
            var arrow = part.LastIndexOf("->", StringComparison.Ordinal);
            if (arrow < 0) continue;
            var peer = part[(arrow + 2)..].Trim();
            if (peer.Length == 0) continue;
            string ip;
            int? port = null;
            if (peer.StartsWith('['))
            {
                var close = peer.LastIndexOf(']');
                if (close <= 1) continue;
                ip = peer[1..close];
                if (int.TryParse(peer[(close + 1)..].TrimStart(':'), out var bracketPort)) port = bracketPort;
            }
            else
            {
                var colon = peer.LastIndexOf(':');
                if (colon <= 0) continue;
                ip = peer[..colon];
                if (int.TryParse(peer[(colon + 1)..], out var plainPort)) port = plainPort;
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
