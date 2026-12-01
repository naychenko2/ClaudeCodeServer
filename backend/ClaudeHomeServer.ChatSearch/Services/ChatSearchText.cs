using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.ChatSearch;

// Индексированная запись истории: то, что реально едет в messages_meta/messages_fts.
// Ordinal — индекс записки в исходном списке истории, ПРОПУЩЕННЫЕ записки в нумерации
// участвуют: ключ (session_id, ordinal) и порядок внутри истории при timestamp=null
// не зависят от того, какие записки оказались в индексе.
// ContentHash — SHA-256 содержимого записки (см. ChatSearchText.ContentHash): по нему
// повтор записи — no-op, а правка текста при том же числе записей — переспись строки.
public sealed record ExtractedMessage(
    int Ordinal,
    ChatSearchRole Role,
    long? Timestamp,
    string Body,
    string? Attachments,
    string ContentHash);

// Экстрактор и построитель запроса индекса содержимого чатов (CS-2).
//
// Состав индекса — таблица «Что индексируем» разреза (Арх-1 §2): только текст, видимый
// в ленте. user_message — кроме служебных директив (SystemDirective) и плашек штаба
// (StaffNote); text основного агента — кроме текста сабагента (ParentToolUseId);
// error — своей ролью с низким весом; AttachedPaths — путями в слабой колонке,
// содержимое файлов не читаем. Thinking, tool Input/Result, PromptSnapshot, module Data
// и неизвестные kind — вне поиска: новый тип записей попадает в индекс только после
// явного расширения экстрактора (default-ветка), а не случайно.
//
// Роли human/agent/auto различаются по полям записки (разрез: «Human/agent/auto
// различаются ролью; human получает больший вес») — именованные строки в БД.
public static class ChatSearchText
{
    // Prefix добавляется только к последнему токену длиной ≥3 (контракт q):
    // «поиск*» находит и «поиск», и «поисковая»; короткие хвосты — точные.
    public const int PrefixTokenMinLen = 3;

    private static readonly string[] RoleColumns = ["human", "agent", "auto", "assistant", "error"];

    // Извлечение индексированных записей из толерантно прочитанной истории.
    // Ordinal — позиция в исходном списке (0..count-1), skipped-записки нумерацию не сдвигают.
    public static IReadOnlyList<ExtractedMessage> Extract(IReadOnlyList<StoredMessage> history)
    {
        var result = new List<ExtractedMessage>();
        for (var ordinal = 0; ordinal < history.Count; ordinal++)
        {
            ChatSearchRole role;
            string body;
            long? ts;
            string? attachments = null;

            switch (history[ordinal])
            {
                case StoredUserMessage um when um.SystemDirective == true || um.StaffNote is not null:
                    continue; // служебная директива и плашка штаба — не реплика говорящего
                case StoredUserMessage um:
                    role = um.ViaAgent == true ? ChatSearchRole.Agent
                        : um.Auto == true ? ChatSearchRole.Auto
                        : ChatSearchRole.Human;
                    body = um.Text;
                    ts = um.Timestamp;
                    attachments = JoinPaths(um.AttachedPaths);
                    break;
                case StoredTextMessage tm when tm.ParentToolUseId is not null:
                    continue; // сабагентный текст — вне основной ленты
                case StoredTextMessage tm:
                    role = ChatSearchRole.Assistant;
                    body = tm.Text;
                    ts = tm.Timestamp;
                    break;
                case StoredErrorMessage em:
                    role = ChatSearchRole.Error;
                    body = em.Text; // Details/Action — под «Подробностями» карточки, в поиск не едут
                    ts = em.Timestamp;
                    break;
                default:
                    continue; // thinking/tool/result/cost/… и неизвестные kind — вне поиска
            }

            if (string.IsNullOrWhiteSpace(body))
            {
                // Хвост R-CS-2: сообщение без текста, но с вложениями — искомое по путям
                // (таблица «Что индексируем»: AttachedPaths — слабая колонка). Тело пустое,
                // строка остаётся; без вложений и без текста искать нечего — строки нет.
                if (attachments is null) continue;
                body = string.Empty;
            }
            result.Add(new ExtractedMessage(ordinal, role, ts, body, attachments, ContentHash(history[ordinal])));
        }
        return result;
    }

    // SHA-256 содержимого записки. Сериализация ДЕСЕРИАЛИЗОВАННОГО объекта (System.Text.Json
    // пишет свойства по порядку объявления типа), а не байтов строки в history.json:
    // одинаковое содержимое даёт одинаковый хеш независимо от формата файла, любое
    // изменение текста или полей записки — другой.
    public static string ContentHash(StoredMessage message)
    {
        var canonical = JsonSerializer.SerializeToUtf8Bytes(message, typeof(StoredMessage));
        return Convert.ToHexString(SHA256.HashData(canonical)).ToLowerInvariant();
    }

    // Сборка FTS5-выражения из пользовательского q. null — content-запроса нет
    // (пустой q или ни одного letter/digit-токена): вызывающий отвечает title-only
    // (contentSearched=false), к FTS не идёт.
    //
    // I6: кавычки/скобки/OR/NEAR/двоеточия — НЕ язык запросов MVP, для нас это разделители;
    // токены — AND (implicit в FTS5), каждый токен — quoted-фраза: слово-колонка FTS
    // («body», «attachments») не начинает читаться как column-query и не даёт ложных
    // совпадений по всем строкам. Последний токен длиной ≥3 получает prefix-звёздочку
    // (после кавычки — валидная FTS5-запись, проверено тестами).
    public static string? BuildMatchExpression(string q)
    {
        var tokens = TokenizeQuery(q);
        if (tokens.Count == 0) return null;

        var sb = new StringBuilder();
        for (var i = 0; i < tokens.Count; i++)
        {
            if (i > 0) sb.Append(' ');
            var token = tokens[i];
            var prefix = i == tokens.Count - 1 && token.Length >= PrefixTokenMinLen;
            sb.Append('"').Append(token.Replace("\"", "\"\"")).Append('"').Append(prefix ? "*" : "");
        }
        return sb.ToString();
    }

    // Разбор q на токены по Unicode letters/digits (unicode61-совместимо: кириллица и
    // accented-буквы — часть токена). Регистр сохраняем: case folding делает unicode61
    // на обеих сторонах (проверено разрезом: «БЫСТРЫЙ» находит «Быстрый»).
    public static IReadOnlyList<string> TokenizeQuery(string q)
    {
        var tokens = new List<string>();
        if (string.IsNullOrEmpty(q)) return tokens;

        var sb = new StringBuilder();
        foreach (var ch in q)
        {
            if (char.IsLetterOrDigit(ch)) sb.Append(ch);
            else if (sb.Length > 0) { tokens.Add(sb.ToString()); sb.Clear(); }
        }
        if (sb.Length > 0) tokens.Add(sb.ToString());
        return tokens;
    }

    internal static string RoleToColumn(ChatSearchRole role) => RoleColumns[(int)role];

    // Неизвестное значение колонки роли → Assistant: строка остаётся читаемой,
    // вес остаётся обычным (сбой чтения не должен резать выдачу).
    internal static ChatSearchRole RoleFromColumn(string column) => column switch
    {
        "human" => ChatSearchRole.Human,
        "agent" => ChatSearchRole.Agent,
        "auto" => ChatSearchRole.Auto,
        "error" => ChatSearchRole.Error,
        _ => ChatSearchRole.Assistant,
    };

    // Реальных путей нет — колонки нет (null), а не пустая строка: «пустой путь» — не путь.
    private static string? JoinPaths(string[]? paths)
    {
        if (paths is not { Length: > 0 }) return null;
        var kept = paths.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray();
        return kept.Length > 0 ? string.Join('\n', kept) : null;
    }
}
