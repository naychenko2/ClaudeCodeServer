namespace ClaudeHomeServer.Models;

/// <summary>
/// Что в продукте считается «живой» сессией.
///
/// Определение одно на всех потребителей: сводка главной (<c>HomeController</c>) и гейдж
/// <c>ccs.sessions.active</c>. До этого предикат жил локальной функцией в контроллере,
/// а телеметрия считала совсем другое — размер реестра сессий, то есть все чаты, когда-либо
/// созданные и не удалённые. График «активных сессий» показывал сотни и после рестарта
/// не падал, потому что мерил не то.
/// </summary>
public static class SessionLiveness
{
    /// <summary>
    /// Сессия работает или ждёт человека. Пустой новорождённый чат тоже висит в
    /// <see cref="SessionStatus.Starting"/> (процесс claude стартует лениво, при первом
    /// сообщении) — это не активность, поэтому Starting засчитывается только когда
    /// сообщения уже были.
    /// </summary>
    public static bool IsLive(this Session s) =>
        s.Status is SessionStatus.Working or SessionStatus.Waiting
        || (s.Status is SessionStatus.Starting && s.MessageCount > 0);

    /// <summary>
    /// Были ли в записи чата персистентные следы активности: хоть одно сообщение
    /// человека, директива процесса, карточка ленты или отметка «чат занят». Пустой
    /// новорождённый чат (их нет) — не «оборванный ход»: процесса никогда не было.
    /// Это другой вопрос, чем <see cref="IsLive"/>: <c>HasContentEvidence</c> меряет
    /// «были ли следы хода» (то, что лежит на диске в самом <c>Session</c>),
    /// <c>IsLive</c> — «идёт ли ход сейчас»; тождества между ними нет и сводить их
    /// в один предикат нельзя. В <c>ChatVisibility</c> этот же персистентный ряд —
    /// часть условия «пусто» (там поверх него живая лента <c>Accumulator</c> —
    /// состояние в памяти записи, а не в самом <c>Session</c>; при загрузке реестра
    /// сессий её ещё нет). Здесь — только персистентная часть.
    /// </summary>
    public static bool HasContentEvidence(this Session s) =>
        s.MessageClaimed == true || s.MessageCount > 0
        || s.LastMessage is not null || s.LastUserMessageAt is not null;
}
