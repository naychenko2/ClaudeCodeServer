using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Access;

namespace ClaudeHomeServer.Services.ChatSearch;

// REST-поиск по чатам (CS-4, разрез Арх-1 §4): scope, живая видимость и postfilter,
// title+content-ранжирование, серверные parts сниппета, cursor и честная полнота.
//
// Источники истины не переносятся: название и архив читаются ЖИВЫМИ из Session, права
// решает только актуальный IProjectAccess.ResolveSession. SQL-hint'ы индекса
// (owner/project) — грубое сокращение кандидатов и правами НЕ являются: каждый content-hit
// повторно проверяется актуальной видимостью до сериализации. Ни один hit не отдаёт чужой
// или чужой приватный чат — это инвариант шага.
//
// Порядок (контракт): exact title → prefix title → substring title → content; внутри
// title-уровня — recency (UpdatedAt), затем chatId; внутри content — bm25 с весом роли →
// recency → chatId (порядок держит ChatSearchIndex, здесь он не переставляется).
// Одна строка на чат: title-совпадение вытесняет content-совпадение того же чата.
public sealed class ChatSearchService(
    ISessionDirectory sessions,
    IProjectManager projects,
    IProjectAccess access,
    ChatSearchIndex index,
    ChatSearchIndexer indexer)
{
    // Курсор: fingerprint состава запроса + позиция в общем ordering — сколько title-строк
    // выдано (T) и сколько content-строк ПРОЙДЕНО (C, с вытесненными и невидимыми).
    // Weak consistency при живом индексе (контракт): между страницами чат мог измениться;
    // клиент дедуплицирует по chatId, а не полагается на неизменность.
    private sealed record CursorPayload(string F, int T, int C);

    public ChatSearchResponse Search(string? userId, ChatSearchRequest request)
    {
        // Проект обязан быть доступен ДО любого обращения к индексу: чужой/несуществующий —
        // 404, и существование проекта не раскрываем.
        if (request.ProjectId is not null && access.Resolve(userId, request.ProjectId) is null)
            throw new ChatSearchRequestException(404, "project_not_found", "Проект не найден");

        var q = (request.Q ?? string.Empty).Trim();
        var archived = request.Archived;
        var scopeKey = request.ProjectId is not null
            ? "project:" + request.ProjectId
            : request.Global ? "global" : "personal";
        var fingerprint = Fingerprint(userId ?? string.Empty, q, scopeKey, archived);

        var (state, indexReady) = IndexState();

        // Пустой q — пустой ответ: к FTS не идём. Форму ответа держим той же, чтобы клиент
        // не различал «нет запроса» и «нет результатов».
        if (q.Length == 0)
            return new ChatSearchResponse([], null, Complete: true, state, ContentSearched: false);

        var (titleSkip, contentSkip) = DecodeCursor(request.Cursor, fingerprint);

        // Живой visible-set в scope: название/архив/приватность/членство/рубильник — из
        // актуальных Session и IProjectAccess, а не из индекса.
        var visible = VisibleSessions(userId, request, archived);
        var visibleById = visible.ToDictionary(s => s.Id, StringComparer.Ordinal);

        // Title-ветка — живая, по актуальному Session.Name (в FTS названий нет по построению).
        var titleHits = new List<(Session Session, int Tier)>();
        foreach (var s in visible)
        {
            if (string.IsNullOrEmpty(s.Name)) continue;
            var tier = TitleTier(s.Name, q);
            if (tier >= 0) titleHits.Add((s, tier));
        }
        titleHits.Sort(static (a, b) =>
        {
            var c = a.Tier.CompareTo(b.Tier);
            if (c != 0) return c;
            c = b.Session.UpdatedAt.CompareTo(a.Session.UpdatedAt);
            return c != 0 ? c : string.CompareOrdinal(a.Session.Id, b.Session.Id);
        });

        // Content-ветка: от двух Unicode-символов. Один символ — честный title-only.
        var hasContent = q.EnumerateRunes().Count() >= 2;
        var titleCount = titleHits.Count;

        var titleFrom = Math.Min(titleSkip, titleCount);
        var titleTo = Math.Min(titleFrom + request.Limit, titleCount);
        var contentNeed = request.Limit - (titleTo - titleFrom);

        ChatSearchResult? content = null;
        if (hasContent && contentNeed > 0)
        {
            // Hint'ы — только сокращение SQL-кандидатов: проект виден целиком, личное —
            // по арендатору, глобально — без сокращения. Права ими не решаются (postfilter).
            content = index.Search(new ChatSearchQuery
            {
                Q = q,
                Limit = contentNeed,
                Offset = contentSkip,
                ProjectHint = request.ProjectId,
                OwnerHint = request.ProjectId is null && !request.Global ? userId : null,
            });
        }

        // Одна строка на чат: title-совпадение вытесняет content-совпадение того же чата.
        var titleIds = new HashSet<string>(titleHits.Select(t => t.Session.Id), StringComparer.Ordinal);

        var items = new List<ChatSearchItem>(request.Limit);
        for (var i = titleFrom; i < titleTo; i++)
            items.Add(BuildTitleItem(titleHits[i].Session));

        // Postfilter КАЖДОГО content-hit: видимость перепроверяется заново, а не берётся из
        // SQL-hint'а; удалённый/осиротевший чат отсутствует в visibleById и выпадает.
        // consumedContent считает ПРОЙДЕННЫЕ строки (включая вытесненные title-дублем и
        // невидимые) — иначе курсор повторял бы их или терял следующий за ними.
        var consumedContent = contentSkip;
        var contentExhausted = true;
        if (content is not null)
        {
            foreach (var hit in content.Hits)
            {
                if (items.Count >= request.Limit) { contentExhausted = false; break; }
                consumedContent++;
                if (!visibleById.ContainsKey(hit.SessionId)) continue;
                if (access.ResolveSession(userId, hit.SessionId) is null) continue;
                if (titleIds.Contains(hit.SessionId)) continue;
                items.Add(BuildContentItem(visibleById[hit.SessionId], hit));
            }
        }

        var moreTitles = titleTo < titleCount;
        var moreContent = hasContent && (content is null || !content.Complete || !contentExhausted);
        // Курсор — по факту продолжения в любой ветке, а НЕ по заполненности видимой
        // страницы: postfilter (невидимый hit) и вытеснение content-дубля title-строкой
        // дают короткую страницу при moreContent=true. Без курсора видимые совпадения за
        // прочитанной порцией становятся недостижимы (контракт пагинации CS-4).
        var nextCursor = moreTitles || moreContent
            ? EncodeCursor(fingerprint, titleTo, consumedContent)
            : null;

        // Полнота: title-ветка полна, если все её совпадения на странице; content-ветка —
        // только когда индекс готов, кандидаты не усечены (ни limit, ни потолком) и все
        // прочитанные строки пройдены. Усечённая страница (есть nextCursor) полной не
        // считается никогда.
        var complete = hasContent
            ? content is not null && content.Complete && contentExhausted && indexReady && !moreTitles
            : !moreTitles;
        if (nextCursor is not null) complete = false;

        // contentSearched — факт применения content-ветки (content != null), а не длина q:
        // title-ветка могла занять весь limit, и тогда FTS не вызывался вовсе (M3).
        return new ChatSearchResponse(items, nextCursor, complete, state, ContentSearched: content is not null);
    }

    // Живой набор чатов в scope: проект — его чаты, global — все доступные проекты плюс
    // «Личное», без обоих — только личные. Архив — производный признак (Session.IsArchived),
    // видимость — IProjectAccess.ResolveSession (приватность, членство, рубильник, права).
    private List<Session> VisibleSessions(string? userId, ChatSearchRequest request, string archived)
    {
        var result = new List<Session>();
        foreach (var s in sessions.GetAll())
        {
            if (request.ProjectId is not null)
            {
                if (!string.Equals(s.ProjectId, request.ProjectId, StringComparison.Ordinal)) continue;
            }
            else if (!request.Global && s.ProjectId is not null)
            {
                continue; // «Личное» — только чаты вне проекта
            }

            if (!ArchiveMatches(s, archived)) continue;
            if (access.ResolveSession(userId, s.Id) is null) continue;
            result.Add(s);
        }
        return result;
    }

    private static bool ArchiveMatches(Session session, string archived) => archived switch
    {
        "include" => true,
        "only" => session.IsArchived,
        _ => !session.IsArchived,
    };

    // Уровень title-совпадения: 0 exact, 1 prefix, 2 substring, -1 нет. Регистр не важен
    // (unicode61/index и живой поиск по имени ведут себя одинаково — case folding).
    private static int TitleTier(string name, string q)
    {
        if (name.Equals(q, StringComparison.OrdinalIgnoreCase)) return 0;
        if (name.StartsWith(q, StringComparison.OrdinalIgnoreCase)) return 1;
        return name.Contains(q, StringComparison.OrdinalIgnoreCase) ? 2 : -1;
    }

    private ChatSearchItem BuildTitleItem(Session session) =>
        new(session, ProjectName(session), Match: null);

    private ChatSearchItem BuildContentItem(Session session, ChatSearchHit hit) =>
        new(session, ProjectName(session), new ChatSearchMatch(
            ChatSearchText.RoleToColumn(hit.Role),
            hit.Ordinal,
            hit.Timestamp,
            hit.Parts));

    // Проект — только для проектного чата; чужой проект сюда не попадает (visible-set),
    // поэтому имя доступного проекта раскрывать безопасно.
    private string? ProjectName(Session session) =>
        session.ProjectId is null ? null : projects.GetById(session.ProjectId)?.Name;

    private (string State, bool Ready) IndexState()
    {
        try
        {
            if (index.HasIndexErrors()) return ("degraded", false);
            return indexer.IndexReady ? ("ready", true) : ("indexing", false);
        }
        catch (Exception)
        {
            // Сам вопрос про индекс не должен бросать: нет ответа — не готов, честный degraded.
            return ("degraded", false);
        }
    }

    // ───── cursor ─────

    private static string Fingerprint(string userId, string q, string scopeKey, string archived) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
            userId + "\n" + q + "\n" + scopeKey + "\n" + archived))).ToLowerInvariant();

    private static (int TitleSkip, int ContentSkip) DecodeCursor(string? cursor, string fingerprint)
    {
        if (string.IsNullOrEmpty(cursor)) return (0, 0);
        CursorPayload? payload;
        try
        {
            payload = JsonSerializer.Deserialize<CursorPayload>(FromBase64Url(cursor));
        }
        catch (Exception)
        {
            throw CursorMismatch();
        }
        if (payload is null || payload.F != fingerprint || payload.T < 0 || payload.C < 0)
            throw CursorMismatch();
        return (payload.T, payload.C);
    }

    private static ChatSearchRequestException CursorMismatch() =>
        new(400, "cursor_mismatch", "Курсор не соответствует запросу");

    private static string EncodeCursor(string fingerprint, int titleSkip, int contentSkip) =>
        ToBase64Url(JsonSerializer.SerializeToUtf8Bytes(
            new CursorPayload(fingerprint, titleSkip, contentSkip)));

    private static string ToBase64Url(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static byte[] FromBase64Url(string value)
    {
        var s = value.Replace('-', '+').Replace('_', '/');
        s = (s.Length % 4) switch
        {
            2 => s + "==",
            3 => s + "=",
            _ => s,
        };
        return Convert.FromBase64String(s);
    }
}
