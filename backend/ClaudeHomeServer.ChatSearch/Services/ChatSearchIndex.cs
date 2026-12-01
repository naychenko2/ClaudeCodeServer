using System.Security.Cryptography;
using System.Text;
using ClaudeHomeServer.Protocol;
using Microsoft.Data.Sqlite;
// SessionIdGuard — из ClaudeHomeServer.Services (спина Core): виден из вложенного
// namespace вертикали без using.

namespace ClaudeHomeServer.Services.ChatSearch;

// Драйвер производного индекса содержимого чатов на SQLite FTS5 (CS-2).
//
// Файл: data/chat-search/index.db — одна БД на инстанс, один писатель вертикали.
// Источники истины здесь не живут: текст читается из history через шов IChatSearchSource,
// названия и права — живые Session/Project; в FTS не копируются НИЧЕГО из названий/прав
// (переименование, архивация и смена видимости не требуют переиндексации).
//
// Схема (user_version=1):
//   messages_meta — идентификация строки: (session_id, ordinal) уникальна, роль, ts,
//     owner/project-hints (грубое сокращение кандидатов, НЕ права), content_hash записки;
//   messages_fts — contentful FTS5 (unicode61) по тому же rowid, что у messages_meta:
//     body + attachments (пути вложенных файлов слабой колонкой). Текст держится только
//     здесь, в meta не дублируется; rowid задаётся при вставке — тот же, что у meta-строки.
//     (Contentless content='' не годится: у него snippet() возвращает NULL — проверено пробой.)
//   chat_state — состояние чата: history_key, файловый штамп (mtime,length) для дешёвого
//     skip'а reconcile (CS-3), число индексированных записей и хеш всего содержимого —
//     по ним поздняя правка при неизменном числе записей отличается от «не изменилось»;
//     last_error — для backoff индексера (CS-3).
//
// Конкурентность: писатель сериализуется локом по пути БД (внутри процесса) и
// BEGIN IMMEDIATE + busy_timeout (между процессами); meta и FTS меняются ОДНОЙ
// транзакцией — сбой возвращает ошибку операции, частичной записи не бывает.
// Повтор с тем же content_hash — no-op.
public sealed class ChatSearchIndex : IDisposable
{
    private const int SnippetTokens = 12; // потолок сниппета (I6: потолки q/page/snippet)

    // Текущая версия схемы БД. Поднимать вместе с новой ступенькой в Migrate.
    private const int SchemaVersion = 1;

    private readonly string _dbPath;
    private readonly string _connStr;
    private readonly Lock _writeLock = new();
    private readonly ILogger<ChatSearchIndex>? _log;

    // Сколько раз за жизнь экземпляра реально вычислен snippet() (строка второго
    // этапа). Проба на инвариант «не больше limit на поиск» меряет его, а не косвенное
    // время ответа; наружу не отдаётся — только internal-доступен.
    private long _snippetComputations;
    internal long SnippetComputations => Volatile.Read(ref _snippetComputations);

    // Открытие и миграция сериализуются в процессе: два сервиса на одном файле
    // (рестарт хоста, тесты) не мигрируют одновременно. Между процессами — BEGIN IMMEDIATE.
    private static readonly Lock OpenLock = new();

    public ChatSearchIndex(IConfiguration config, ILogger<ChatSearchIndex>? log = null)
    {
        _log = log;
        var dataDir = Path.GetDirectoryName(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))
            ?? Path.Combine(AppContext.BaseDirectory, "data");
        _dbPath = config["ChatSearchDbPath"] ?? Path.Combine(dataDir, "chat-search", "index.db");
        Directory.CreateDirectory(Path.GetDirectoryName(_dbPath)!);
        // Pooling=false: файл БД держится открытым пулом и после Dispose (как у
        // ProjectEventLogService — там ClearPool). Для индексера проще не держать пул:
        // тесты удаляют временный каталог сразу после Dispose.
        _connStr = new SqliteConnectionStringBuilder
        {
            DataSource = _dbPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = false,
        }.ToString();
        Init();
    }

    public void Dispose() => SqliteConnection.ClearPool(new SqliteConnection(_connStr));

    private void Init()
    {
        lock (OpenLock)
        {
            using var c = OpenConnection();
            Exec(c, "PRAGMA journal_mode=WAL;");
            Exec(c, "PRAGMA synchronous=NORMAL;");
            Migrate(c);
        }
    }

    // Лесенка миграций по PRAGMA user_version — по образцу ProjectEventLogService:
    // «CREATE TABLE IF NOT EXISTS» на существующей БД промолчит, и расхождение схемы
    // всплывёт в рантайме; версия в БД каждая ступенька ровно один раз.
    private void Migrate(SqliteConnection c)
    {
        Exec(c, "BEGIN IMMEDIATE;");
        try
        {
            var version = Convert.ToInt32(Scalar(c, "PRAGMA user_version;") ?? 0);
            if (version < SchemaVersion)
            {
                Exec(c, """
                    CREATE TABLE IF NOT EXISTS messages_meta(
                      id INTEGER PRIMARY KEY,
                      session_id TEXT NOT NULL,
                      history_key TEXT NOT NULL,
                      ordinal INTEGER NOT NULL,
                      role TEXT NOT NULL,
                      ts INTEGER,
                      owner_hint TEXT,
                      project_hint TEXT,
                      content_hash TEXT NOT NULL
                    );
                    CREATE UNIQUE INDEX IF NOT EXISTS ux_meta_session_ordinal ON messages_meta(session_id, ordinal);
                    CREATE INDEX IF NOT EXISTS ix_meta_session ON messages_meta(session_id);

                    -- contentful FTS5: текст нигде, кроме FTS (meta его не дублирует); rowid — тот же, что у meta.
                    -- переспись строки = delete+insert той же транзакцией (см. UpsertChatLocked).
                    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
                      body, attachments, tokenize='unicode61'
                    );

                    CREATE TABLE IF NOT EXISTS chat_state(
                      session_id TEXT PRIMARY KEY,
                      history_key TEXT NOT NULL,
                      mtime_ms INTEGER,
                      length_bytes INTEGER,
                      indexed_count INTEGER NOT NULL DEFAULT 0,
                      content_hash TEXT NOT NULL,
                      indexed_at TEXT NOT NULL,
                      last_error TEXT
                    );
                    """);
                // user_version не принимает параметр — только литерал
                Exec(c, $"PRAGMA user_version={SchemaVersion};");
            }
            Exec(c, "COMMIT;");
        }
        catch
        {
            try { Exec(c, "ROLLBACK;"); } catch { /* транзакция уже закрыта */ }
            throw;
        }
    }

    private SqliteConnection OpenConnection()
    {
        var c = new SqliteConnection(_connStr);
        c.Open();
        // busy_timeout — параметр соединения, а не БД: ставим на каждом открытом соединении
        Exec(c, "PRAGMA busy_timeout=5000;");
        return c;
    }

    // Записать чат в индекс: полный список толерантно прочитанной истории (Extract
    // делает состав и ordinal'ы). meta и FTS меняются одной транзакцией; сбой — ошибка
    // операции без частичной записи.
    //
    // Дифф по (session_id, ordinal) и content_hash:
    //   • тот же хеш у тех же ordinal'ов — no-op, файл не трогается (повторный проход
    //     дешёвый; правка текста при неизменном числе записей — другой хеш → переспись);
    //   • изменённые/новые/исчезнувшие строки — delete+insert в той же транзакции.
    public ChatIndexOutcome UpsertChat(
        string sessionId,
        string historyKey,
        string? ownerHint,
        string? projectHint,
        IReadOnlyList<StoredMessage> history,
        ChatHistoryStamp? stamp = null)
    {
        if (!SessionIdGuard.IsSafe(sessionId)) throw new ArgumentException($"Небезопасный sessionId: {sessionId}");
        if (!SessionIdGuard.IsSafe(historyKey)) throw new ArgumentException($"Небезопасный historyKey: {historyKey}");

        return UpsertExtracted(sessionId, historyKey, ownerHint, projectHint, ChatSearchText.Extract(history), stamp);
    }

    // Запись уже извлечённых строк (тот же путь, что у публичного UpsertChat без
    // экстракции; тесты проверяют транзакцию на синтетических наборах строк).
    internal ChatIndexOutcome UpsertExtracted(
        string sessionId,
        string historyKey,
        string? ownerHint,
        string? projectHint,
        IReadOnlyList<ExtractedMessage> extracted,
        ChatHistoryStamp? stamp = null)
    {
        // Валидация ключей — на входе записи, а не только публичного метода:
        // internal-путь вызывается и напрямую (тесты).
        if (!SessionIdGuard.IsSafe(sessionId)) throw new ArgumentException($"Небезопасный sessionId: {sessionId}");
        if (!SessionIdGuard.IsSafe(historyKey)) throw new ArgumentException($"Небезопасный historyKey: {historyKey}");

        // Хеш всего содержимого — по ordinal-порядку хешей: порядок строк в списке
        // не должен менять итог.
        var joined = string.Join('\n', extracted.Select(e => e.ContentHash));
        var chatHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(joined))).ToLowerInvariant();

        lock (_writeLock)
        {
            using var c = OpenConnection();
            Exec(c, "BEGIN IMMEDIATE;");
            try
            {
                var outcome = UpsertChatLocked(c, sessionId, historyKey, ownerHint, projectHint, extracted, chatHash, stamp);
                Exec(c, "COMMIT;");
                return outcome;
            }
            catch
            {
                try { Exec(c, "ROLLBACK;"); } catch { /* транзакция уже закрыта */ }
                throw; // вызывающий (индексер CS-3) пишет last_error и идёт дальше
            }
        }
    }

    private static ChatIndexOutcome UpsertChatLocked(
        SqliteConnection c, string sessionId, string historyKey, string? ownerHint, string? projectHint,
        IReadOnlyList<ExtractedMessage> extracted, string chatHash, ChatHistoryStamp? stamp)
    {
        var stored = ReadStored(c, sessionId); // (ordinal → content_hash) текущих строк чата

        var unchanged = stored.Count == extracted.Count;
        if (unchanged)
            foreach (var e in extracted)
                if (!stored.TryGetValue(e.Ordinal, out var oldHash) || oldHash != e.ContentHash) { unchanged = false; break; }

        var now = DateTime.UtcNow.ToString("O");
        if (unchanged)
        {
            // Тот же набор и те же содержимые — строк не касаемся; фиксируем наблюдение
            // (штамп и время), чтобы следующий проход прошёл по дешёвой ветке.
            UpsertChatState(c, sessionId, historyKey, stamp, extracted.Count, chatHash, now, lastError: null);
            return new ChatIndexOutcome(Indexed: 0, NoOp: true);
        }

        if (stored.Count > 0)
        {
            // FTS-строки удаляются ПЕРВЫМИ: их rowid'ы читаются из meta, пока meta на месте.
            using var del = c.CreateCommand();
            del.CommandText = "DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages_meta WHERE session_id=@sid);";
            del.Parameters.AddWithValue("@sid", sessionId);
            del.ExecuteNonQuery();
            del.CommandText = "DELETE FROM messages_meta WHERE session_id=@sid;";
            del.ExecuteNonQuery();
        }

        foreach (var e in extracted)
        {
            using var ins = c.CreateCommand();
            ins.CommandText = """
                INSERT INTO messages_meta(session_id, history_key, ordinal, role, ts, owner_hint, project_hint, content_hash)
                VALUES(@sid, @hk, @ord, @role, @ts, @oh, @ph, @ch);
                """;
            ins.Parameters.AddWithValue("@sid", sessionId);
            ins.Parameters.AddWithValue("@hk", historyKey);
            ins.Parameters.AddWithValue("@ord", e.Ordinal);
            ins.Parameters.AddWithValue("@role", ChatSearchText.RoleToColumn(e.Role));
            ins.Parameters.AddWithValue("@ts", (object?)e.Timestamp ?? DBNull.Value);
            ins.Parameters.AddWithValue("@oh", (object?)ownerHint ?? DBNull.Value);
            ins.Parameters.AddWithValue("@ph", (object?)projectHint ?? DBNull.Value);
            ins.Parameters.AddWithValue("@ch", e.ContentHash);
            ins.ExecuteNonQuery();
            var rowid = (long)Scalar(c, "SELECT last_insert_rowid();")!;

            using var fts = c.CreateCommand();
            fts.CommandText = "INSERT INTO messages_fts(rowid, body, attachments) VALUES(@id, @body, @att);";
            fts.Parameters.AddWithValue("@id", rowid);
            fts.Parameters.AddWithValue("@body", e.Body);
            fts.Parameters.AddWithValue("@att", (object?)e.Attachments ?? DBNull.Value);
            fts.ExecuteNonQuery();
        }

        UpsertChatState(c, sessionId, historyKey, stamp, extracted.Count, chatHash, now, lastError: null);
        return new ChatIndexOutcome(Indexed: extracted.Count, NoOp: false);
    }

    private static void UpsertChatState(
        SqliteConnection c, string sessionId, string historyKey, ChatHistoryStamp? stamp,
        int indexedCount, string chatHash, string indexedAt, string? lastError)
    {
        using var cmd = c.CreateCommand();
        cmd.CommandText = """
            INSERT INTO chat_state(session_id, history_key, mtime_ms, length_bytes, indexed_count, content_hash, indexed_at, last_error)
            VALUES(@sid, @hk, @mtime, @len, @cnt, @ch, @at, @err)
            ON CONFLICT(session_id) DO UPDATE SET
              history_key=excluded.history_key, mtime_ms=excluded.mtime_ms, length_bytes=excluded.length_bytes,
              indexed_count=excluded.indexed_count, content_hash=excluded.content_hash,
              indexed_at=excluded.indexed_at, last_error=excluded.last_error;
            """;
        cmd.Parameters.AddWithValue("@sid", sessionId);
        cmd.Parameters.AddWithValue("@hk", historyKey);
        cmd.Parameters.AddWithValue("@mtime", (object?)stamp?.LastWriteUtc?.ToUnixTimeMilliseconds() ?? DBNull.Value);
        cmd.Parameters.AddWithValue("@len", (object?)stamp?.LengthBytes ?? DBNull.Value);
        cmd.Parameters.AddWithValue("@cnt", indexedCount);
        cmd.Parameters.AddWithValue("@ch", chatHash);
        cmd.Parameters.AddWithValue("@at", indexedAt);
        cmd.Parameters.AddWithValue("@err", (object?)lastError ?? DBNull.Value);
        cmd.ExecuteNonQuery();
    }

    private static Dictionary<int, string> ReadStored(SqliteConnection c, string sessionId)
    {
        var map = new Dictionary<int, string>();
        using var cmd = c.CreateCommand();
        cmd.CommandText = "SELECT ordinal, content_hash FROM messages_meta WHERE session_id=@sid;";
        cmd.Parameters.AddWithValue("@sid", sessionId);
        using var r = cmd.ExecuteReader();
        while (r.Read()) map[r.GetInt32(0)] = r.GetString(1);
        return map;
    }

    // Удалить строки чата по sessionId (контракт IChatSearchChangeSink.OnSessionDeleted:
    // id ЧАТА, не historyKey — у resume-двойников общий ключ истории).
    public void DeleteChat(string sessionId)
    {
        if (!SessionIdGuard.IsSafe(sessionId)) throw new ArgumentException($"Небезопасный sessionId: {sessionId}");
        lock (_writeLock)
        {
            using var c = OpenConnection();
            Exec(c, "BEGIN IMMEDIATE;");
            try
            {
                // rowid'ы meta читаются ДО удаления meta — FTS-строки привязаны к ним.
                using var delFts = c.CreateCommand();
                delFts.CommandText = "DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages_meta WHERE session_id=@sid);";
                delFts.Parameters.AddWithValue("@sid", sessionId);
                delFts.ExecuteNonQuery();
                using var del = c.CreateCommand();
                del.CommandText = "DELETE FROM messages_meta WHERE session_id=@sid;";
                del.Parameters.AddWithValue("@sid", sessionId);
                del.ExecuteNonQuery();
                using var delState = c.CreateCommand();
                delState.CommandText = "DELETE FROM chat_state WHERE session_id=@sid;";
                delState.Parameters.AddWithValue("@sid", sessionId);
                delState.ExecuteNonQuery();
                Exec(c, "COMMIT;");
            }
            catch
            {
                try { Exec(c, "ROLLBACK;"); } catch { /* транзакция уже закрыта */ }
                throw;
            }
        }
    }

    // Поиск содержимого: параметризованный MATCH (q и FTS-выражение — параметры, ничего
    // не интерполируется), порядок — bm25 → recency (свежие выше; null-метка — после
    // метких, внутри — ordinal) → chatId; одна строка на чат — лучшее сообщение в нём.
    // Пустой/бессмысленный q — пустой ответ без обращения к FTS.
    //
    // Два этапа (доработка R-CS-2): ранжирование — rank-only, без snippet(), и срезано
    // потолком кандидатов (limit + overfetch): snippet() по всем совпадениям частого
    // слова стоит линейно по их числу (замер: 44 тыс. совпадений — 2,2 с со snippet
    // против 0,2 с без). Snippet добирается вторым запросом ровно по rowid'ам строк
    // выдачи — не больше limit вычислений; достигнут потолка кандидатов — Complete=false.
    public ChatSearchResult Search(ChatSearchQuery query)
    {
        var q = (query.Q ?? string.Empty).Trim();
        if (q.Length == 0 || q.Length > ChatSearchQuery.MaxQueryLength) return new ChatSearchResult([], true);
        var match = ChatSearchText.BuildMatchExpression(q);
        if (match is null) return new ChatSearchResult([], true); // content-ветки нет — title-only решает вызывающий (CS-4)

        var limit = Math.Clamp(query.Limit, 1, ChatSearchQuery.MaxLimit);
        var cap = limit + Math.Clamp(query.CandidateOverfetch, 0, ChatSearchQuery.MaxCandidateOverfetch);

        using var c = OpenConnection();

        // Этап 1, ранжирование. Три уровня как прежде: сначала кандидаты с bm25
        // (FTS-функции нельзя внутри window-ORDER BY — «unable to use function bm25
        // in the requested context»), затем ROW_NUMBER по уже вычисленным колонкам,
        // затем отбор лучших на чат — но без snippet и с LIMIT по потолку кандидатов.
        using var rank = c.CreateCommand();
        rank.CommandText = """
            SELECT rowid, session_id, ordinal, role, ts
            FROM (
              SELECT rowid, session_id, ordinal, role, ts, rank,
                     ROW_NUMBER() OVER (
                       PARTITION BY session_id
                       ORDER BY rank, CASE WHEN ts IS NULL THEN 1 ELSE 0 END, ts DESC, ordinal
                     ) AS rn
              FROM (
                SELECT messages_fts.rowid AS rowid, m.session_id AS session_id, m.ordinal AS ordinal,
                       m.role AS role, m.ts AS ts, bm25(messages_fts, 1.0, 0.2) AS rank
                FROM messages_fts
                JOIN messages_meta m ON m.id = messages_fts.rowid
                WHERE messages_fts MATCH @m
              )
            )
            WHERE rn = 1
            ORDER BY rank, CASE WHEN ts IS NULL THEN 1 ELSE 0 END, ts DESC, session_id
            LIMIT @cap;
            """;
        rank.Parameters.AddWithValue("@m", match);
        rank.Parameters.AddWithValue("@cap", cap);

        var candidates = new List<(long Rowid, ChatSearchHit Hit)>();
        using (var r = rank.ExecuteReader())
        {
            while (r.Read())
            {
                candidates.Add((r.GetInt64(0), new ChatSearchHit(
                    r.GetString(1),
                    r.GetInt32(2),
                    ChatSearchText.RoleFromColumn(r.GetString(3)),
                    r.IsDBNull(4) ? null : r.GetInt64(4),
                    [])));
            }
        }

        // Это ровно тот случай, ради которого делён запрос: победителей больше, чем
        // помещается в выдачу, — ответ усечён потолком, а не выбран целиком.
        var complete = candidates.Count < cap;

        // Выдаём ровно limit первых (порядок уже общий: bm25 → recency → chatId).
        var taken = candidates.Take(limit).ToList();
        var partsByRowid = FetchSnippets(c, match, taken.Select(t => t.Rowid).ToList());
        var hits = new List<ChatSearchHit>(taken.Count);
        foreach (var (rowid, hit) in taken)
            hits.Add(hit with { Parts = partsByRowid.TryGetValue(rowid, out var p) ? p : [] });

        return new ChatSearchResult(hits, complete);
    }

    // Этап 2, сниппеты: отдельный запрос snippet() ровно по rowid'ам строк выдачи —
    // не больше limit вычислений на весь поиск. Счётчик вычислений — доказательство
    // пробой (тест «не выше limit»), не косвенным временем ответа.
    //
    // Тот же MATCH обязателен в самом запросе: без full-text контекста snippet() не
    // знает, что подсвечивать, и отдаёт текст без маркеров (проверено пробой). С rowid
    // в явном условии план идёт по rowid-дереву (≤limit строк), MATCH проверяет их —
    // второго прохода по всему корпусу здесь нет.
    private Dictionary<long, IReadOnlyList<SearchPart>> FetchSnippets(SqliteConnection c, string match, IReadOnlyList<long> rowids)
    {
        var byRowid = new Dictionary<long, IReadOnlyList<SearchPart>>();
        if (rowids.Count == 0) return byRowid;

        using var cmd = c.CreateCommand();
        var names = new List<string>(rowids.Count);
        for (var i = 0; i < rowids.Count; i++)
        {
            var name = "@r" + i;
            names.Add(name);
            cmd.Parameters.AddWithValue(name, rowids[i]);
        }
        cmd.CommandText =
            "SELECT rowid, snippet(messages_fts, 0, '[', ']', '…', " + SnippetTokens + ") FROM messages_fts WHERE rowid IN (" + string.Join(", ", names) + ") AND messages_fts MATCH @m;";
        cmd.Parameters.AddWithValue("@m", match);

        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            Interlocked.Increment(ref _snippetComputations);
            byRowid[r.GetInt64(0)] = ParseSnippet(r.IsDBNull(1) ? "" : r.GetString(1));
        }
        return byRowid;
    }

    // snippet() → parts: служебные маркеры разбираются здесь, сырой markup клиенту не уходит.
    internal static IReadOnlyList<SearchPart> ParseSnippet(string snippet)
    {
        var parts = new List<SearchPart>();
        if (string.IsNullOrEmpty(snippet)) return parts;
        var sb = new StringBuilder();
        var inMatch = false;
        foreach (var ch in snippet)
        {
            if (ch == '[') { Flush(parts, sb, inMatch); inMatch = true; }
            else if (ch == ']') { Flush(parts, sb, inMatch); inMatch = false; }
            else sb.Append(ch);
        }
        Flush(parts, sb, inMatch);
        return parts;
    }

    private static void Flush(List<SearchPart> parts, StringBuilder sb, bool match)
    {
        if (sb.Length == 0) return;
        parts.Add(new SearchPart(sb.ToString(), match));
        sb.Clear();
    }

    private static object? Scalar(SqliteConnection c, string sql)
    {
        using var cmd = c.CreateCommand();
        cmd.CommandText = sql;
        return cmd.ExecuteScalar();
    }

    private static void Exec(SqliteConnection c, string sql)
    {
        using var cmd = c.CreateCommand();
        cmd.CommandText = sql;
        cmd.ExecuteNonQuery();
    }
}
