using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Mcp.Http;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Notes.Wiki;
using ClaudeHomeServer.Services.Spheres;

namespace ClaudeHomeServer.Services.Notes;

// Read-only notes_read для саги старта фичи (B2 разреза «Персоны заводят фичи сами»): снимок
// заметки-брифа читается с теми же правилами, что у notes_read тулсета, но проверяется для
// КАЖДОГО получателя брифа — caller, lead и текущих получателей общего чата/эпика. Хоть один
// не видит — отказ единым текстом без title/content, до записи операции («ноль эффектов»).
// Потребитель — FeatureStartService (Main) через Core-шов INoteBriefReader.
//
// Правила получателя-персоны (по notes_read тулсета):
//  • tool:notes — право на сервер заметок вообще (EffectiveToolEnabled, формулы TryResolve);
//  • narrow-дом: заметки только из источника-дома (проект чата получателя); дом null — чат вне
//    проекта, широкая рамка владельца: источники не сужаются;
//  • страница вики — единая точка правды WikiVisibility.SectionsFor; вне набора — тот же
//    отказ, что и несуществующая (NotesToolset.WikiPageVisible — общий read-гейт тулсета и
//    reader'а). Текст видимой страницы — RedactLinks по пересечению наборов ВСЕХ получателей:
//    ссылка, видимая одному и скрытая другому, едет как [скрыто].
//  • обычная заметка — текст пользователя, его не трогаем (ADR-036, решение 6).
public sealed class NoteBriefReader(
    NotesService notes,
    IPersonaResolver personas,
    IMcpPersonaBindings bindings,
    ISphereDirectory? spheres = null,
    IProjectManager? projects = null) : INoteBriefReader
{
    // Единый текст отказа: без title/content закрытой заметки и без имени виноватого получателя.
    internal const string BriefNotVisible = "Заметка-бриф не видна получателям (brief_not_visible_to_recipients)";

    public NoteBriefResult Read(string ownerId, string noteId, IReadOnlyList<NoteBriefReceiver> receivers)
    {
        var detail = notes.GetDetail(ownerId, noteId);
        if (detail is null)
            return new NoteBriefResult.Refused($"Заметка {noteId} не найдена.");

        // Страница вики проверяет набор видимости (его собирают spheres/projects) — их отсутствие
        // (тестовая обвязка) fail-closed даёт пустой набор: страница не видна нигде.
        var isWiki = detail.Source == NotesService.WikiKey;
        HashSet<string>? intersection = null;
        foreach (var r in receivers)
        {
            if (r.PersonaId is null) continue; // человек-получатель: владелец, видит всё
            var persona = personas.Get(r.PersonaId, ownerId);
            if (persona is null || !bindings.EffectiveToolEnabled(ownerId, persona, "notes"))
                return new NoteBriefResult.Refused(BriefNotVisible);
            if (!isWiki)
            {
                // narrow-дом: заметки только из источника-дома получателя
                if (r.ProjectId is { } home && detail.Source != home)
                    return new NoteBriefResult.Refused(BriefNotVisible);
                continue;
            }
            var visible = VisibleSetFor(ownerId, r, persona);
            if (!NotesToolset.WikiPageVisible(detail, visible))
                return new NoteBriefResult.Refused(BriefNotVisible);
            intersection ??= new HashSet<string>(visible, StringComparer.Ordinal);
            intersection.IntersectWith(visible);
        }
        var content = isWiki
            ? WikiVisibility.RedactLinks(detail.Content, intersection ?? [])
            : detail.Content;
        return new NoteBriefResult.Ok(
            new NoteBrief(detail.Id, detail.Title, detail.Source, detail.UpdatedAt, content));
    }

    // Набор видимых разделов получателя — та же единая точка правды, что у wiki_query/recall:
    // SectionsFor, НЕ собирать самому.
    private HashSet<string> VisibleSetFor(string ownerId, NoteBriefReceiver r, Persona persona)
    {
        var visible = spheres is null || projects is null
            ? []
            : WikiVisibility.SectionsFor(ownerId,
                new WikiVisibility.CallContext(r.ProjectId, persona), spheres, projects);
        return new HashSet<string>(visible, StringComparer.Ordinal);
    }
}
