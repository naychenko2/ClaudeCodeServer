using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Mcp.Http;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Notes.Wiki;
using ClaudeHomeServer.Services.Spheres;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Services.Notes;

// Read-only notes_read для саги старта фичи (B2 разреза «Персоны заводят фичи сами»): снимок
// заметки-брифа читается с теми же правилами, что у notes_read тулсета, но проверяется для
// КАЖДОГО получателя брифа. Получателей задаёт вызов: персона вызова и руководитель целевого
// проекта — получателей уже созданного чата/эпика здесь нет (хвост ревью R-B2 п.2). Хоть один
// не видит — отказ единым текстом без title/content, до записи операции («ноль эффектов»);
// повтор записанной операции при недоступной заметке идёт по сохранённому снимку
// (FeatureStartService.StoredNoteBrief), живой заметки он не требует.
// Потребитель — FeatureStartService (Main) через Core-шов INoteBriefReader.
//
// Правила получателя-персоны (по notes_read тулсета):
//  • tool:notes — право на сервер заметок вообще (EffectiveToolEnabled, формулы TryResolve);
//  • narrow-дом: заметки только из источника-дома (проект чата получателя); дом null — чат вне
//    проекта, широкая рамка владельца: источники не сужаются. Это строже, чем у notes_read для
//    страницы вики (там узкая рамка сужает только ссылки, а не саму страницу) — решение
//    сознательное (хвост ревью R-B2 п.5): весь текст брифа копируется целиком в Description
//    эпика и в инициатор, т.е. становится общим для всех получателей, поэтому он должен быть
//    виден каждому из них. Обычная (не вики) заметка чужого дома — включая личный vault —
//    брифом не становится: отказ fail-closed, без частичного текста.
//  • страница вики — единая точка правды WikiVisibility.SectionsFor; вне набора — тот же
//    отказ, что и несуществующая (NotesToolset.WikiPageVisible — общий read-гейт тулсета и
//    reader'а). Текст видимой страницы — RedactLinks по пересечению наборов ВСЕХ получателей:
//    ссылка, видимая одному и скрытая другому, едет как [скрыто].
//  • обычная заметка — текст пользователя, его не трогаем (ADR-036, решение 6).
//
// ADR-039 §7: каждое чтение ТЕКСТА страницы вики агентом учитывается тем же ключом, что
// notes_read (вид Read, ключ — путь страницы под pages/). Reader — путь вне ручки/инструмента:
// сторож полноты перечня (WikiReadCountingGuardTests) его рефлексией не видит — инвариант
// держит вызов RecordRead ниже и Ref-строка в перечне сторожа (B2-r1).
public sealed class NoteBriefReader(
    NotesService notes,
    IPersonaResolver personas,
    IMcpPersonaBindings bindings,
    IConfiguration config,
    ISphereDirectory? spheres = null,
    IProjectManager? projects = null,
    ILogger<NoteBriefReader>? log = null) : INoteBriefReader
{
    // Единый текст отказа: без title/content закрытой заметки и без имени виноватого получателя.
    // Формулировка по факту проверки: заметка недоступна её получателям (узкая рамка дома или
    // право на сервер заметок) — не «не видна вообще» (хвост ревью R-B2 п.5).
    internal const string BriefNotVisible = "Заметка-бриф недоступна её получателям (brief_not_visible_to_recipients)";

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
        // ADR-039 §7: текст страницы ушёл в снимок — чтение учитывается (сбой учёта не отменяет снимок)
        RecordRead(ownerId, detail.Path, isWiki);
        return new NoteBriefResult.Ok(
            new NoteBrief(detail.Id, detail.Title, detail.Source, detail.UpdatedAt, content));
    }

    // Учёт чтения страницы вики (ADR-039 §7): тот же ключ и вид, что у notes_read
    // (NotesToolset.RecordWikiReads: ключ detail.Path, вид Read — агент читает текст страницы).
    // Свой try: сбой учёта не отменяет снимок брифа (та же логика, что у recall).
    private void RecordRead(string ownerId, string pageKey, bool isWiki)
    {
        if (!isWiki) return;
        try
        {
            // dataDir — та же формула, что у всех сервисов вертикали (DataPath указывает на projects.json)
            var dataDir = Path.GetDirectoryName(Path.GetFullPath(
                config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json")))!;
            WikiReadsStore.RecordMany(WikiPaths.Root(dataDir, ownerId), [(pageKey, WikiReadKind.Read)], DateTimeOffset.UtcNow);
        }
        catch (Exception ex)
        {
            log?.LogWarning(ex, "Учёт чтения вики при чтении брифа саги для {Owner}", ownerId);
        }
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
