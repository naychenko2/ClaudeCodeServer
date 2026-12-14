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
    public static HashSet<string> FindSteerProofIds(string? transcriptPath, IEnumerable<string>? ids) =>
        FindSteerProofIds(transcriptPath, ids, consumedOnly: false);

    // Та же проба, но ТОЛЬКО «потреблённые» формы: (1) user-запись с uuid и (3) remove
    // absorbed_mid_turn — строку уже ВПИЛА В СЕБЯ идущий ход. queued-форма (2) сюда не входит:
    // она значит «строка принята в очередь CLI», исполнение ещё впереди (ход-продолжение).
    // Нужна раннему вердикту на primary result (инцидент 14.12.2026, чат c5b96e2a): уточнение,
    // впитавшееся в ход, хвост-продолжение не получит, а вердикт ждал окна ContinuationStart
    // Grace — чат висел в Working после показанного ответа. По «потреблённым» формам эпизод
    // закрывается сразу; по queued — окно должно дожить ход-продолжение.
    public static HashSet<string> FindSteerConsumedIds(string? transcriptPath, IEnumerable<string>? ids) =>
        FindSteerProofIds(transcriptPath, ids, consumedOnly: true);

    private static HashSet<string> FindSteerProofIds(string? transcriptPath, IEnumerable<string>? ids,
        bool consumedOnly)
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
        ScanTranscriptTail(transcriptPath, line =>
        {
            ScanProofLine(line, wanted, found, consumedOnly);
            return found.Count == wanted.Count;
        }, maxBytes: null);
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
        ScanTranscriptTail(transcriptPath, line =>
        {
            ScanProofLine(line, wanted, found, consumedOnly: false);
            return found.Count == wanted.Count;
        }, maxBytes: Math.Max(0, tailBytes));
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
    // Битые строки, отсутствующий файл и ошибки ФС проходят без необработанного исключения:
    // вызывающий остаётся со своим «не найдено» (для id — недоказанным, для LastUserText — null).
    // Колбэк onLine вызывается для каждой целой строки — от конца файла к началу; true
    // означает «достаточно, стой». Всё состояние разбора — в locals вызова и его колбэке:
    // два одновременных прохода одного path не разделяют ничего (т.2 конкурентности).
    private static void ScanTranscriptTail(string path, Func<ReadOnlySpan<byte>, bool> onLine, int? maxBytes)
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
            while (pos > 0 && (maxBytes is null || readTotal < maxBytes))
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
                // целые строки декодируются целиком. Строки куска идут ОТ КОНЦА к началу —
                // ближе к концу файла раньше: LastUserText берёт последний текст, а не первый
                // (для id-поиска порядок безразличен, семантика та же).
                // Первый фрагмент куска — хвост строки, начатой раньше: его начало — середина
                // строки, он не парсится; цел только при достижении начала файла. Фрагменты
                // между '\n' — целые строки с настоящим началом. Последний фрагмент:
                // восстановленная строка (хвост дописан) или строка без переводa на конце
                // прочитанного — последняя в файле и без переводa не считается целой (она может
                // дописываться прямо сейчас); начало строки, чей хвост за пределами окна чтения,
                // — тоже не целая.
                // 1) Фрагмент после последнего '\n' куска: восстановленная строка (её хвост был
                // carry) либо начало строки, хвост которой за пределами окна; при pos == 0 это
                // последняя строка файла — без завершающего переводa не считается целой.
                var lastNl = chunk.LastIndexOf((byte)'\n');
                if (lastNl + 1 < chunk.Length)
                {
                    var rest = chunk.AsSpan(lastNl + 1);
                    if (known && onLine(rest)) return;
                }
                // 2) Строки между '\n' — от последней к первой. Цела строка с настоящим
                // началом (после '\n') либо с началом файла (pos == 0).
                var segEnd = lastNl;
                for (var i = lastNl - 1; i >= 0; i--)
                {
                    if (chunk[i] != (byte)'\n') continue;
                    var lineStart = i + 1;
                    if ((lineStart > 0 || pos == 0) && onLine(chunk.AsSpan(lineStart, segEnd - lineStart)))
                        return;
                    segEnd = i;
                }
                // 3) Первый фрагмент [0..первого '\n') — после цикла его конец в segEnd: хвост
                // строки, начатой за границей блока, — не целая; целая только при pos == 0
                // (её начало — начало файла).
                if (pos == 0 && segEnd > 0 && onLine(chunk.AsSpan(0, segEnd))) return;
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
    // consumedOnly — считать только «потреблённые» формы (см. FindSteerConsumedIds).
    private static void ScanProofLine(ReadOnlySpan<byte> lineBytes, HashSet<string> wanted,
        HashSet<string> found, bool consumedOnly)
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
            if (IsSteerProofLine(doc.RootElement, wanted, consumedOnly, out var provenId)) found.Add(provenId);
        }
        catch (JsonException) { /* обрезанная/битая строка — недоказанное, идём дальше */ }
    }

    // Точные формы доказательства доставки steer-id (P1 · durable-формы):
    // (1) user-запись с этим uuid; (2) attachment queued_command с этим source_uuid;
    // (3) queue-operation remove с reason=absorbed_mid_turn и этим commandUuid.
    // enqueue, remove с другой причиной, assistant, api-request-blob и просто подстрока без
    // точной структуры доказательством НЕ являются — формы проверяются полями, не текстом.
    // consumedOnly: формы (1) и (3) — строку ВПИЛА идущий ход (исполнение состоялось);
    // форма (2) — только принята в очередь CLI, исполнение впереди (см. FindSteerConsumedIds).
    private static bool IsSteerProofLine(JsonElement root, HashSet<string> wanted, bool consumedOnly,
        out string provenId)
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
        if (!consumedOnly
            && TryString(root, "type") == "attachment"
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
    // --resume. Читается только хвост (как у LastRecordUuid): у длинных сессий файл —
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

    // Текст последнего пользовательского текста транскрипта — строкового content user-записи
    // хода (тот, что сравнивается со стартовым текстом ре-аттемта).
    // Служебные user-записи — content-массив ИСКЛЮЧИТЕЛЬНО из tool_result-блоков (дозивший
    // агент вернул инструмент) — НЕ отменяют durability прежнего текста: такой массив —
    // не пользовательский ход, поиск продолжается к более раннему строковому тексту
    // (инвариант «нет второго submit»: иначе tool_result после сабмита давал бы null и
    // ре-аттемпт пересылал тот же текст вторично).
    // Настоящий пользовательский content-массив (image, смешанный с пользовательскими
    // блоками) и content без строки — null в безопасную сторону: сравнить со строкой хода
    // нельзя, поиск за таким рядомом не продолжается. Нет подходящего текста во всём файле,
    // файла нет, любая ошибка ФС — тоже null: вызывающий трактует как «текста нет» и не
    // skip'ает submit.
    // Потолка хвоста нет (его отсутствие — не доказательство): общий обратный проход
    // (ScanTranscriptTail) идёт блоками до первого подходящего текста или начала файла,
    // строки на границах блоков склеиваются. Неполная последняя строка (CLI дописывает
    // прямо сейчас) не читается в этом вызове — её увидит следующий.
    public static string? LastUserText(string? transcriptPath)
    {
        if (transcriptPath is null) return null;
        string? result = null;
        var decided = false;
        ScanTranscriptTail(transcriptPath, line =>
        {
            var (stop, text) = ClassifyUserTextLine(line);
            if (!stop) return false;
            result = text;
            decided = true;
            return true;
        }, maxBytes: null);
        return decided ? result : null;
    }

    // Одна строка для LastUserText: stop — вердикт по этой строке (дальше не ищем),
    // text — найденный пользовательский текст (null — «сравнить не с чем», safe-сторона).
    // stop=false — строка не пользовательский текст (служебная, чужая, битая): продолжаем.
    private static (bool Stop, string? Text) ClassifyUserTextLine(ReadOnlySpan<byte> lineBytes)
    {
        var line = System.Text.Encoding.UTF8.GetString(lineBytes).TrimEnd('\r');
        if (line.Length == 0) return (false, null);
        // Быстрый отсев без парсинга: служебные и чужие строки не парсим вовсе.
        if (!line.Contains("\"type\":\"user\"", StringComparison.Ordinal)
            && !line.Contains("\"type\": \"user\"", StringComparison.Ordinal)) return (false, null);
        try
        {
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || TryString(root, "type") != "user") return (false, null);
            if (!root.TryGetProperty("message", out var msg) || msg.ValueKind != JsonValueKind.Object) return (false, null);
            // Служебные вставки CLI (isMeta «Continue…», task-notification) — не стартовые
            // тексты ходов: проскакиваем, durability текста хода они не отменяют
            if (root.TryGetProperty("isMeta", out var meta) && meta.ValueKind == JsonValueKind.True) return (false, null);
            if (root.TryGetProperty("origin", out var origin)
                && origin.ValueKind == JsonValueKind.Object
                && origin.TryGetProperty("kind", out var ok)
                && ok.GetString() == "task-notification") return (false, null);
            if (TryString(msg, "role") != "user") return (false, null);
            if (!msg.TryGetProperty("content", out var content)) return (true, null);
            if (content.ValueKind == JsonValueKind.String) return (true, content.GetString());
            if (content.ValueKind != JsonValueKind.Array) return (true, null);
            // Content-массив: сплошной tool_result — служебная отдача инструмента,
            // не пользовательский ряд → продолжаем поиск прежнего текста. Массив с любым
            // пользовательским блоком (image и пр., в т.ч. смешанный) или пустой — чужой
            // ряд: сравнить со строкой хода нельзя, вердикт null без продолжения.
            var hasToolResult = false;
            foreach (var block in content.EnumerateArray())
            {
                if (block.ValueKind == JsonValueKind.Object && TryString(block, "type") == "tool_result")
                {
                    hasToolResult = true;
                    continue;
                }
                return (true, null);
            }
            return hasToolResult ? (false, null) : (true, null);
        }
        catch (JsonException) { return (false, null); /* обрезанная/битая строка — идём дальше к целым */ }
    }
}
