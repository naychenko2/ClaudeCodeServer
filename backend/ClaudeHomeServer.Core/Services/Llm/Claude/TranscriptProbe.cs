using System.Text.Json;

namespace ClaudeHomeServer.Services.Llm.Claude;

// Точечный доступ к главному транскрипту сессии (<flat-cwd>/<sessionId>.jsonl) без ватчера.
// Нужен для проверки durability сабмита перед skip-реаттемптом хода (инцидент 16.08.2026):
// CLI пишет user-сообщение в .jsonl только когда ЧИТАЕТ его из stdin — убитый до чтения
// процесс не фиксирует сообщение, и повторный ход обязан идти обычным submit'ом, а не
// «доиграется через --resume».
//
// Примитив спины (Этап 5, финал линии Llm): чистая работа с файлом транскрипта без
// состояния и без чужих зависимостей (BCL + `TranscriptRoots`, тоже Core). Нужен обеим
// сторонам границы — вертикали (`ClaudeSession`, `MainTranscriptTailer`,
// `WorkflowAgentParser`) и спине (`SessionManager`), поэтому переехал в Core целиком
// по образцу `SafePath`/`CmdlineEstimate`, а не через шов: статической функции без
// состояния интерфейс не нужен. Namespace сохранён — call-site'ы не изменились.
// `public`, а не `internal`: из Core internal-тип не виден ни Main, ни Llm
// (IVT у Core стоит только на тесты).
public static class TranscriptProbe
{
    // Путь главного транскрипта — те же корни и уплощение cwd, что у MainTranscriptTailer
    // (единственная точка поиска, чтобы поиск не разъезжался между потребителями).
    public static string? FindMainTranscript(string cwd, string claudeSessionId)
    {
        var flat = string.Concat(cwd.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-'));
        foreach (var root in TranscriptRoots.AllowedRoots)
        {
            if (!Directory.Exists(root)) continue;

            var byConvention = Path.Combine(root, flat, claudeSessionId + ".jsonl");
            if (File.Exists(byConvention)) return byConvention;

            foreach (var projDir in Directory.GetDirectories(root))
            {
                var candidate = Path.Combine(projDir, claudeSessionId + ".jsonl");
                if (File.Exists(candidate)) return candidate;
            }
        }
        return null;
    }

    // ТОЧНЫЙ путь главного транскрипта этой сессии: только соглашение
    // {profileRoot}/projects/<flat-cwd>/<csid>.jsonl, где profileRoot — фактический профиль
    // прогона (CLAUDE_CONFIG_DIR того хода). Никакого обхода чужих корней и фолбэк-перебора
    // папок (в отличие от FindMainTranscript выше): нужен доказательству доставки уточнения
    // (W2-STDIN/W3-JOURNAL), а оно действительно только в профиле, где этот прогон реально запущен —
    // копия в чужом профиле (тот же csid) не говорит ничего о том, дошёл ли текст до ЭТОЙ
    // сессии. null профиль / нет файла по соглашению — null: недоказанное не считается доставленным.
    public static string? FindMainTranscriptExact(string? profileRoot, string cwd, string claudeSessionId)
    {
        if (string.IsNullOrEmpty(profileRoot) || string.IsNullOrEmpty(cwd) || string.IsNullOrEmpty(claudeSessionId)) return null;
        var flat = string.Concat(cwd.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-'));
        var byConvention = Path.Combine(profileRoot!, "projects", flat, claudeSessionId + ".jsonl");
        return File.Exists(byConvention) ? byConvention : null;
    }

    // Batch-проба набора steer-id: ОДИН обратный проход по транскрипту вместо N чтений файла.
    // Возвращает подмножество id, доказанных точными формами записей (IsSteerProofLine);
    // недоказанные просто отсутствуют в результате. Путь null/нет файла/ошибка ФС — пустое
    // множество: недоказанное не считается доставленным (в сторону потери, а не ложного «дошло»).
    // Порядок вердикта и выбор точного пути (FindMainTranscriptExact) — вне этой функции:
    // она лишь читает один файл, обход чужих профилей не добавляет.
    public static HashSet<string> FindSteerProofIds(string? transcriptPath, IEnumerable<string>? ids)
    {
        var wanted = new HashSet<string>(StringComparer.Ordinal);
        if (ids is not null)
        {
            foreach (var id in ids)
                if (!string.IsNullOrEmpty(id)) wanted.Add(id);
        }
        var found = new HashSet<string>(StringComparer.Ordinal);
        if (transcriptPath is null || wanted.Count == 0) return found;
        // Без потолка хвоста: поиск идёт до начала файла, пока не доказаны все id.
        ScanTranscriptTail(transcriptPath, wanted, found, maxBytes: null);
        return found;
    }

    // Есть ли в транскрипте user-запись с этим uuid — доказательство, что строку ЧИТАЛ процесс
    // этой сессии (CLI пишет user-сообщение в .jsonl при приёме из stdin; тот же вывод, на котором
    // держится durability сабмита — см. LastUserText). Отличие от эха: эхо — сигнал stdout, его
    // может не быть вовсе или не быть у другой сессии; запись в своём транскрипте — факт этой сессии.
    // false — файла нет, uuid не найден в хвосте, любая ошибка ФС: недоказанное не считается
    // доставленным (в сторону потери, а не ложного «дошло»).
    // Окно — хвост файла (дефолт тот же, что у соседних методов): проверка идёт сразу за
    // хвостовым result, добавка лежала перед ним. Реализована через общий обратный проход
    // (ScanTranscriptTail) с этим окном — та же семантика, что была, одной реализацией разбора.
    public static bool ContainsUserUuid(string? transcriptPath, string uuid, int tailBytes = 256 * 1024)
    {
        if (transcriptPath is null || string.IsNullOrEmpty(uuid)) return false;
        var wanted = new HashSet<string>(StringComparer.Ordinal) { uuid };
        var found = new HashSet<string>(StringComparer.Ordinal);
        ScanTranscriptTail(transcriptPath, wanted, found, maxBytes: Math.Max(0, tailBytes));
        return found.Contains(uuid);
    }

    // --- Общий обратный проход транскрипта (batch-проба) ---

    // Размер блока обратного чтения: границы блоков приходятся на произвольные байты —
    // разрезанные строки склеиваются carry, см. ScanTranscriptTail.
    private const int ScanBlockBytes = 64 * 1024;

    // Общий обратный проход файла: с конца, блоками, до доказательства всех id либо начала
    // файла (maxBytes == null) либо прочтения maxBytes байт. Буферы и набор найденного —
    // локальны вызову (никакого общего static/экземплярного состояния): два одновременных
    // прохода по одному path не смешивают результаты; строка, дописанная после начала прохода,
    // вправе не попасть в этот вызов — она будет видна следующему.
    // Неполная строка на границе блока склеивается (см. ниже) и парсится целой; строка без
    // завершающего перевода на конце прочитанного — не целая: она может дописываться прямо
    // сейчас, и её доказательством не считаем.
    // Битые строки, отсутствующий файл и ошибки ФС оставляют соответствующие id недоказанными,
    // без необработанного исключения.
    private static void ScanTranscriptTail(string path, HashSet<string> wanted, HashSet<string> found, int? maxBytes)
    {
        try
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            var pos = checked((int)fs.Length); // транскрипты — десятки МБ; гигантский файл даст overflow → ошибка → недоказанное
            var readTotal = 0;
            // Строка, разрезанная границей предыдущего (более ближнего к концу) блока: её хвост —
            // первый прочитанный фрагмент того блока; tailKnown — что этот хвост прочитан (пустой
            // хвост = граница попала ровно на перевод строки, строка целиком в следующем блоке).
            // При чтении следующего (более дальнего) блока хвост дописывается к его концу:
            // начало строки в этом блоке + хвост = целая строка. Строка длиннее блока режется
            // несколько раз — хвост растёт и остаётся carry, пока не встретится её начало.
            byte[] tail = Array.Empty<byte>();
            var tailKnown = false;
            while (pos > 0 && found.Count < wanted.Count && (maxBytes is null || readTotal < maxBytes))
            {
                var size = Math.Min(ScanBlockBytes, pos);
                if (maxBytes is not null) size = Math.Min(size, maxBytes.Value - readTotal);
                pos -= size;
                fs.Seek(pos, SeekOrigin.Begin);
                var chunk = new byte[size + tail.Length];
                fs.ReadExactly(chunk.AsSpan(0, size));
                tail.CopyTo(chunk, size);
                var known = tailKnown;
                readTotal += size;

                // Разбиение по байтам: 0x0A внутри многобайтовых UTF-8-символов не встречается,
                // целые строки декодируются целиком. Первый фрагмент куска — хвост строки, начатой
                // раньше: его начало — середина строки, он не парсится; цел только при достижении
                // начала файла. Фрагменты между '\n' — целые строки с настоящим началом. Последний
                // фрагмент: восстановленная строка (хвост дописан) или строка без переводa на конце
                // прочитанного — последняя в файле и без переводa не считается целой (она может
                // дописываться прямо сейчас); начало строки, чей хвост за пределами окна чтения,
                // — тоже не целая.
                var lineStart = 0;
                for (var i = 0; i < chunk.Length; i++)
                {
                    if (chunk[i] != (byte)'\n') continue;
                    if (lineStart > 0 || pos == 0)
                        ScanProofLine(chunk.AsSpan(lineStart, i - lineStart), wanted, found);
                    lineStart = i + 1;
                }
                // Последний фрагмент: целая восстановленная строка (её хвост был carry) либо
                // начало строки, хвост которой за пределами окна; при pos == 0 это последняя
                // строка файла — без завершающего переводa не считается целой.
                var rest = chunk.AsSpan(lineStart);
                if (!rest.IsEmpty && known)
                    ScanProofLine(rest, wanted, found);
                if (pos == 0) break;
                // Хвост строки, начатой за этой границей: начало куска до первого '\n'.
                var firstNl = chunk.AsSpan(0, size).IndexOf((byte)'\n');
                tail = firstNl == 0 ? [] : chunk.AsSpan(0, firstNl >= 0 ? firstNl : size + tail.Length).ToArray();
                tailKnown = true;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[TranscriptProbe] Не удалось прочитать транскрипт {path}: {ex.Message}");
        }
    }

    // Одна строка транскрипта: является ли она точным доказательством какого-то из id.
    private static void ScanProofLine(ReadOnlySpan<byte> lineBytes, HashSet<string> wanted, HashSet<string> found)
    {
        var line = System.Text.Encoding.UTF8.GetString(lineBytes).TrimEnd('\r');
        if (line.Length == 0) return;
        // Быстрый отсев без парсинга: строки ни с одним из id не смотрим вовсе.
        var hit = false;
        foreach (var id in wanted)
        {
            if (line.Contains(id, StringComparison.Ordinal)) { hit = true; break; }
        }
        if (!hit) return;
        try
        {
            using var doc = JsonDocument.Parse(line);
            if (IsSteerProofLine(doc.RootElement, wanted, out var provenId)) found.Add(provenId);
        }
        catch (JsonException) { /* обрезанная/битая строка — недоказанное, идём дальше */ }
    }

    // Точные формы доказательства доставки steer-id (P1 · durable-формы):
    // (1) user-запись с этим uuid; (2) attachment queued_command с этим source_uuid;
    // (3) queue-operation remove с reason=absorbed_mid_turn и этим commandUuid.
    // enqueue, remove с другой причиной, assistant, api-request-blob и просто подстрока без
    // точной структуры доказательством НЕ являются — формы проверяются полями, не текстом.
    private static bool IsSteerProofLine(JsonElement root, HashSet<string> wanted, out string provenId)
    {
        provenId = "";
        if (root.ValueKind != JsonValueKind.Object) return false;

        // (1) user-запись с этим uuid — строку ЧИТАЛ процесс этой сессии (старая форма).
        if (TryString(root, "type") == "user" && TryString(root, "uuid") is { } uuid && wanted.Contains(uuid))
        {
            provenId = uuid;
            return true;
        }

        // (2) приложенный queued_command с этим source_uuid — CLI принял строку в очередь.
        if (TryString(root, "type") == "attachment"
            && root.TryGetProperty("attachment", out var att) && att.ValueKind == JsonValueKind.Object
            && TryString(att, "type") == "queued_command"
            && TryString(att, "source_uuid") is { } sourceUuid && wanted.Contains(sourceUuid))
        {
            provenId = sourceUuid;
            return true;
        }

        // (3) remove из очереди с reason=absorbed_mid_turn и этим commandUuid — строка
        // впиталась в идущий ход. enqueue и remove с другой причиной — не доставка.
        if (TryString(root, "type") == "queue-operation"
            && TryString(root, "operation") == "remove"
            && TryString(root, "reason") == "absorbed_mid_turn"
            && TryString(root, "commandUuid") is { } commandUuid && wanted.Contains(commandUuid))
        {
            provenId = commandUuid;
            return true;
        }

        return false;
    }

    private static string? TryString(JsonElement obj, string name)
        => obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    // Целостность хвоста транскрипта (КР-наблюдаемость, этап 3): последняя непустая строка
    // JSONL обязана парситься и быть непустым объектом. Оборванная запись (kill посреди
    // записи файла) даёт недописанную строку — такой транскрипт нельзя продолжать через
    // --resume. Хвост читается тем же способом, что LastUserText: у длинных сессий файл —
    // десятки МБ, целиком его не читаем.
    public static bool IsTailIntact(string transcriptPath)
    {
        try
        {
            using var fs = new FileStream(transcriptPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            var tail = new byte[Math.Min(256 * 1024, fs.Length)];
            fs.Seek(-tail.Length, SeekOrigin.End);
            fs.ReadExactly(tail);

            var lines = System.Text.Encoding.UTF8.GetString(tail).Split('\n');
            for (var i = lines.Length - 1; i >= 0; i--)
            {
                var line = lines[i].TrimEnd('\r');
                if (line.Length == 0) continue;
                using var doc = JsonDocument.Parse(line);
                return doc.RootElement.ValueKind == JsonValueKind.Object
                    && doc.RootElement.EnumerateObject().Any();
            }
            return true; // файл из пустых строк — целостности не нарушена
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[TranscriptProbe] Не удалось проверить хвост транскрипта {transcriptPath}: {ex.Message}");
            return false;
        }
    }

    // uuid ПОСЛЕДНЕЙ записи транскрипта — точный якорь границы хода для ветвления чата
    // (шаг 5 фичи chat-branch, документ-основание §4 «Точный якорь»). Пишется на конце
    // каждого хода в StoredResultMessage.TranscriptTailUuid, и тогда резак ищет границу
    // точным сравнением вместо текстового сопоставления.
    //
    // null — файла нет, хвост битый, uuid в последних записях отсутствует либо любая
    // ошибка ФС: вызывающий остаётся на прежнем текстовом пути (fail-open в сторону
    // старого поведения, а не отказ хода из-за не прочитанного якоря).
    // Читается только хвост файла — транскрипты длинных сессий весят десятки МБ.
    public static string? LastRecordUuid(string? transcriptPath, int tailBytes = 256 * 1024)
    {
        if (transcriptPath is null) return null;
        try
        {
            using var fs = new FileStream(transcriptPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            var tail = new byte[Math.Min(tailBytes, fs.Length)];
            fs.Seek(-tail.Length, SeekOrigin.End);
            fs.ReadExactly(tail);

            // Края хвоста режут строки пополам — битые отсеиваются JsonException'ом,
            // идём с конца к первой целой записи с собственным uuid
            var lines = System.Text.Encoding.UTF8.GetString(tail).Split('\n');
            for (var i = lines.Length - 1; i >= 0; i--)
            {
                var line = lines[i].TrimEnd('\r');
                if (line.Length == 0) continue;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    if (doc.RootElement.ValueKind != JsonValueKind.Object) continue;
                    if (!doc.RootElement.TryGetProperty("uuid", out var uuid)
                        || uuid.ValueKind != JsonValueKind.String) continue;
                    var value = uuid.GetString();
                    if (!string.IsNullOrEmpty(value)) return value;
                }
                catch (JsonException) { /* обрезанная/битая строка хвоста — идём дальше к целым */ }
            }
            return null;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[TranscriptProbe] Не удалось прочитать uuid хвоста транскрипта {transcriptPath}: {ex.Message}");
            return null;
        }
    }

    // Петля выкатки (авто-возобновление, ADR-033 «Исключения v1»): ход оборван
    // посреди deploy_start/deploy_rollback — последний tool_use без следующего tool_result.
    // Возобновлённый агент снова выкатит, и так по кругу. null/ошибка ФС — false (fail-open:
    // не возобновлять из-за непрочитанного хвоста хуже, чем пропустить проверку). Читается
    // только хвост файла, как в соседних методах.
    public static bool LastToolUseIsDeployOrRollback(string? transcriptPath)
    {
        if (transcriptPath is null) return false;
        try
        {
            using var fs = new FileStream(transcriptPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            var tail = new byte[Math.Min(256 * 1024, fs.Length)];
            fs.Seek(-tail.Length, SeekOrigin.End);
            fs.ReadExactly(tail);

            var lines = System.Text.Encoding.UTF8.GetString(tail).Split('\n');
            for (var i = lines.Length - 1; i >= 0; i--)
            {
                if (!LineHasDeployToolUse(lines[i])) continue;
                // Нашли последнюю deploy-запись: если после неё (строки с индексом > i)
                // нет tool_result — ход оборван посреди выкатки.
                return !HasToolResultAfter(lines, i);
            }
            return false;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[TranscriptProbe] LastToolUseIsDeployOrRollback ({transcriptPath}): {ex.Message}");
            return false;
        }
    }

    // Строка содержит tool_use deploy_start/deploy_rollback (в content-массиве сообщения).
    private static bool LineHasDeployToolUse(string rawLine)
    {
        var line = rawLine.TrimEnd('\r');
        if (line.Length == 0) return false;
        try
        {
            using var doc = JsonDocument.Parse(line);
            if (!doc.RootElement.TryGetProperty("message", out var msg)) return false;
            if (!msg.TryGetProperty("content", out var content) || content.ValueKind != JsonValueKind.Array) return false;
            foreach (var block in content.EnumerateArray())
            {
                if (block.TryGetProperty("type", out var t) && t.GetString() == "tool_use"
                    && block.TryGetProperty("name", out var n)
                    && n.GetString() is "deploy_start" or "deploy_rollback")
                    return true;
            }
            return false;
        }
        catch (JsonException) { return false; }
    }

    // Есть ли tool_result в строках с индексом > index (т.е. после записи по index).
    private static bool HasToolResultAfter(string[] lines, int index)
    {
        for (var j = index + 1; j < lines.Length; j++)
        {
            var line = lines[j].TrimEnd('\r');
            if (line.Contains("\"tool_result\"", StringComparison.Ordinal)) return true;
        }
        return false;
    }

    // Текст последнего user-сообщения транскрипта (content-строка; массивы блоков — вложения —
    // не сравнить со стартовым текстом хода, возвращаем null). null и при любой ошибке ФС —
    // вызывающий трактует как «текста нет» и не skip'ает submit (безопасная сторона).
    // Читается только хвост файла: транскрипты длинных сессий — десятки МБ.
    public static string? LastUserText(string? transcriptPath, int tailBytes = 256 * 1024)
    {
        if (transcriptPath is null) return null;
        try
        {
            using var fs = new FileStream(transcriptPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            var tail = new byte[Math.Min(tailBytes, fs.Length)];
            fs.Seek(-tail.Length, SeekOrigin.End);
            fs.ReadExactly(tail);

            // Границы хвоста могут резать строки пополам: битые края отбрасываются
            // JsonException'ом при парсинге, целые строки идут с конца
            var lines = System.Text.Encoding.UTF8.GetString(tail).Split('\n');
            for (var i = lines.Length - 1; i >= 0; i--)
            {
                var line = lines[i].TrimEnd('\r');
                if (line.Length == 0) continue;
                // Быстрый отсев без парсинга всей строки
                if (!line.Contains("\"type\":\"user\"", StringComparison.Ordinal)
                    && !line.Contains("\"type\": \"user\"", StringComparison.Ordinal)) continue;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    var root = doc.RootElement;
                    if (!root.TryGetProperty("message", out var msg)) continue;
                    // Служебные вставки CLI (isMeta «Continue…», task-notification) — не стартовые
                    // тексты ходов: проскакиваем, durability текста хода они не отменяют
                    if (root.TryGetProperty("isMeta", out var meta) && meta.ValueKind == JsonValueKind.True) continue;
                    if (root.TryGetProperty("origin", out var origin)
                        && origin.ValueKind == JsonValueKind.Object
                        && origin.TryGetProperty("kind", out var ok)
                        && ok.GetString() == "task-notification") continue;
                    if (!msg.TryGetProperty("role", out var role) || role.GetString() != "user") continue;
                    // Content-массив (вложения) — чужой пользовательский ход: сравнить со строкой
                    // хода нельзя, durability недоказуема — НЕ ищем дальше (safe: без skip)
                    if (!msg.TryGetProperty("content", out var content)) return null;
                    return content.ValueKind == JsonValueKind.String ? content.GetString() : null;
                }
                catch (JsonException) { /* обрезанная/битая строка хвоста — идём дальше к целым */ }
            }
            return null;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[TranscriptProbe] Не удалось прочитать хвост транскрипта {transcriptPath}: {ex.Message}");
            return null;
        }
    }
}
