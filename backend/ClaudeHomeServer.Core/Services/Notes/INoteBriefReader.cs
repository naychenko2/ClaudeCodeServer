namespace ClaudeHomeServer.Services.Notes;

// Read-only notes_read для саги старта фичи (разрез «Персоны заводят фичи сами» §3): снимок
// заметки-брифа читается с теми же правилами видимости, что у notes_read тулсета, и проверяется
// для КАЖДОГО получателя брифа (caller, lead и текущие получатели общего чата/эпика). Отказ —
// единым текстом без title/content закрытой заметки: получатель, которому заметка не видна,
// не должен получать её текст ни через сам бриф, ни через эпик/инициатор.
public sealed record NoteBrief(string Id, string Title, string Source, string UpdatedAt, string Content);

// Контекст получателя брифа: дом — проект чата получателя (узкая рамка: заметки только из
// источника-дома; null — чат вне проекта, широкая рамка владельца), персона — id получателя
// (null — человек-владелец: видит всё).
public sealed record NoteBriefReceiver(string? ProjectId, string? PersonaId);

// Исход read-only notes_read: Ok — снимок; Refused — отказ, Error без title/content.
public abstract record NoteBriefResult
{
    public sealed record Ok(NoteBrief Brief) : NoteBriefResult;
    public sealed record Refused(string Error) : NoteBriefResult;
}

// Реализация живёт в вертикали Notes (там же, где NotesService и правила видимости вики);
// потребитель — FeatureStartService в Main. Подсистема Notes отключена — реализация не
// зарегистрирована, ссылка null: вызов не дойдёт до записи операции (notes_unavailable).
public interface INoteBriefReader
{
    NoteBriefResult Read(string ownerId, string noteId, IReadOnlyList<NoteBriefReceiver> receivers);
}
